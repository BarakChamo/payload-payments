/**
 * @description Charged collections: the plugin's `charges` option makes creating a document in a
 * host collection pay for the work it records. In `reservation` mode the write names a reservation
 * made earlier (by `POST /debit` with `reserve`, or `reserve`) in a hidden virtual field; billing
 * checks that it is held, that its account is the write's payer and that it was made for the
 * write's key, and captures it with the write, in the write's transaction. In `debit` mode billing
 * charges the write's cost in the write's transaction before it is stored, so a rollback undoes it.
 * A database without transactions gets a reserve instead, captured once the write is stored,
 * released when the write fails over REST, and otherwise failed when it lapses: expiry is failure.
 * Billing's hooks run after the host's.
 */

import { invariant } from '@tenets/invariant'
import { APIError } from 'payload'
import type {
	CollectionAfterChangeHook,
	CollectionAfterErrorHook,
	CollectionBeforeChangeHook,
	CollectionConfig,
	PayloadRequest,
} from 'payload'
import { z } from 'zod'

import type { FailurePolicy } from '../http-commands.js'
import type { BillingCatalog } from '../index.js'
import { accountById, resolvePayer } from './accounts.js'
import type { Account } from './accounts.js'
import { transactionOf } from './entries.js'
import { debit } from './ledger.js'
import type { DebitError } from './ledger.js'
import { accessOf, accountsOf, allows } from './ports.js'
import { endReservation, reservationOf } from './reservations.js'

/** @description A document's data as billing's charge functions read it. */
export type ChargeData = Readonly<Record<string, unknown>>

/** @description How creating a document in one collection is paid for. */
export interface CollectionCharge {
	/** @description When it charges; only creates are charged. */
	readonly on?: 'create' | undefined
	/**
	 * @description `reservation`: the write names a held reservation and captures it. `debit`:
	 * billing reserves the write's cost, then captures it once the write is stored.
	 */
	readonly mode: 'reservation' | 'debit'
	/** @description The meter the work is billed on, or how to read it from the data. */
	readonly meter: string | ((data: ChargeData) => string)
	/**
	 * @description Units of the meter. In debit mode, what is charged (1 by default); in reservation
	 * mode, what is captured of the reservation (all of it by default).
	 */
	readonly quantity?: number | ((data: ChargeData) => number) | undefined
	/** @description The operation's idempotency key: the key the reservation was made for. */
	readonly key: (data: ChargeData, req: PayloadRequest) => string
	/**
	 * @description The account that pays. Without it, a member's write is paid by their session's
	 * payer; a staff, service or server write by the reservation's account, and in debit mode it is
	 * refused.
	 */
	readonly account?: ((data: ChargeData, req: PayloadRequest) => string | undefined) | undefined
	/** @description The hidden virtual field that carries the reservation; `billingReservation`. */
	readonly field?: string | undefined
	/** @description Debit mode: how long the reserve lasts if the write never completes. */
	readonly ttlMinutes?: number | undefined
	/** @description Debit mode: what the reserve keeps if it lapses; `release` by default. */
	readonly onFailure?: FailurePolicy | undefined
}

const DEFAULT_FIELD = 'billingReservation'

/** @description The reservations a request's failed writes leave behind, for its error hook. */
const PENDING_KEY = 'payloadPayments:charges'

const DEBIT_STATUSES: Readonly<Record<DebitError['code'], number>> = {
	INSUFFICIENT_CREDITS: 402,
	FEATURE_LOCKED: 403,
	QUOTA_EXHAUSTED: 429,
	UNKNOWN_METER: 400,
	KEY_CONFLICT: 409,
	BILLING_BUSY: 503,
	INVALID_RESERVATION: 400,
}

const refuse = (status: number, code: string, message: string) =>
	new APIError(message, status, { code }, true)

const meterOf = (charge: CollectionCharge, data: ChargeData): string =>
	typeof charge.meter === 'function' ? charge.meter(data) : charge.meter

/** @description The charge's units for the data, if it names any. */
function quantityOf(charge: CollectionCharge, data: ChargeData): number | undefined {
	return typeof charge.quantity === 'function' ? charge.quantity(data) : charge.quantity
}

/** @description The reserves a request made that no completed write captured yet. */
class PendingReserves {
	public readonly ids = new Set<string>()
}

/** @description Whether the caller acts for others: staff, the service, or server code. */
async function privileged(req: PayloadRequest): Promise<boolean> {
	const access = accessOf(req.payload)
	return req.user === null || (await allows(access.usage, req)) || (await allows(access.read, req))
}

/** @description The account the collection names, refused when it does not exist. */
async function namedAccount(req: PayloadRequest, id: string): Promise<Account> {
	const account = await accountById(req.payload, id, req)
	if (account === undefined) {
		throw refuse(400, 'NO_BILLING_ACCOUNT', 'That billing account does not exist.')
	}
	return account
}

/** @description The session's payer: the account it selected, or the caller's personal account. */
async function sessionPayer(catalog: BillingCatalog, req: PayloadRequest): Promise<Account> {
	const session = await accountsOf(req.payload).session(req.payload, req.headers)
	if (session === undefined) {
		throw refuse(401, 'UNAUTHENTICATED', 'Sign in to continue.')
	}
	const payer = await resolvePayer(req.payload, catalog, {
		user: session.user,
		accountId: session.activeAccountId ?? undefined,
	})
	if (!payer.ok) {
		throw refuse(403, 'NO_ACCOUNT', payer.error.message)
	}
	return payer.value
}

/**
 * @description The account a write must be paid by: the collection's, then for staff, service and
 * server writes `fallback` (the reservation's account), then the session's payer.
 */
async function payerOf(
	catalog: BillingCatalog,
	charge: CollectionCharge,
	data: ChargeData,
	req: PayloadRequest,
	fallback: string | undefined,
): Promise<Account> {
	const named = charge.account?.(data, req)
	if (named !== undefined) {
		return namedAccount(req, named)
	}
	if (await privileged(req)) {
		if (fallback === undefined) {
			throw refuse(400, 'NO_BILLING_ACCOUNT', 'Name the billing account this write charges.')
		}
		return namedAccount(req, fallback)
	}
	return sessionPayer(catalog, req)
}

/** @description Reservation mode: the named reservation, checked against the write. */
async function checkedReservation(
	catalog: BillingCatalog,
	charge: CollectionCharge,
	data: ChargeData,
	req: PayloadRequest,
	field: string,
): Promise<string> {
	const id = z.string().min(1).safeParse(data[field])
	if (!id.success) {
		throw refuse(400, 'INVALID_RESERVATION', 'This write needs a billing reservation.')
	}
	const reservation = await reservationOf(req.payload, catalog, id.data, new Date(), req)
	if (reservation === undefined) {
		throw refuse(409, 'UNKNOWN_RESERVATION', 'That billing reservation does not exist.')
	}
	if (reservation.status !== 'held') {
		throw refuse(409, 'RESERVATION_ENDED', 'That billing reservation has already ended.')
	}
	const payer = await payerOf(catalog, charge, data, req, reservation.account)
	if (payer.id !== reservation.account) {
		throw refuse(403, 'FORBIDDEN', 'That billing reservation belongs to another account.')
	}
	const meter = meterOf(charge, data)
	if (reservation.operation !== charge.key(data, req) || (reservation.meter ?? meter) !== meter) {
		throw refuse(409, 'KEY_CONFLICT', 'That billing reservation was made for other work.')
	}
	return reservation.id
}

/**
 * @description Debit mode: pays for the write. Inside the write's transaction it charges outright,
 * so a rollback undoes the charge; outside one it reserves, for the write to capture once stored.
 *
 * @returns The reservation to capture, or `undefined` when the charge already joined the write.
 */
async function payFor(
	catalog: BillingCatalog,
	charge: CollectionCharge,
	data: ChargeData,
	req: PayloadRequest,
): Promise<string | undefined> {
	const account = await payerOf(catalog, charge, data, req, undefined)
	const enclosed = transactionOf(req)
	const paid = await debit(req.payload, catalog, {
		account,
		key: charge.key(data, req),
		meter: meterOf(charge, data),
		quantity: quantityOf(charge, data) ?? 1,
		overageBilling: false,
		...(enclosed
			? { req }
			: { reserve: true, ttlMinutes: charge.ttlMinutes, onFailure: charge.onFailure }),
	})
	if (!paid.ok) {
		throw refuse(DEBIT_STATUSES[paid.error.code], paid.error.code, paid.error.message)
	}
	invariant(
		enclosed || paid.value.reservation !== undefined,
		'A reserved debit names its reservation.',
	)
	return paid.value.reservation
}

/** @description The reserves this request made that no completed write captured yet. */
function pendingOf(req: PayloadRequest): Set<string> {
	const existing: unknown = req.context[PENDING_KEY]
	if (existing instanceof PendingReserves) {
		return existing.ids
	}
	const pending = new PendingReserves()
	req.context[PENDING_KEY] = pending
	return pending.ids
}

/** @description The hooks and hidden field that make creating in a collection pay for its work. */
function chargeParts(catalog: BillingCatalog, charge: CollectionCharge) {
	const field = charge.field ?? DEFAULT_FIELD
	const beforeChange: CollectionBeforeChangeHook = async ({ data, operation, req }) => {
		if (operation !== 'create') {
			return data
		}
		if (charge.mode === 'reservation') {
			return { ...data, [field]: await checkedReservation(catalog, charge, data, req, field) }
		}
		const reservation = await payFor(catalog, charge, data, req)
		if (reservation === undefined) {
			return data
		}
		pendingOf(req).add(reservation)
		return { ...data, [field]: reservation }
	}
	const afterChange: CollectionAfterChangeHook = async ({ data, doc, operation, req }) => {
		const saved: unknown = doc
		const reservation = z.string().optional().parse(data[field])
		if (operation !== 'create' || reservation === undefined) {
			return saved
		}
		const quantity = charge.mode === 'reservation' ? quantityOf(charge, data) : undefined
		const captured = await endReservation(req.payload, catalog, {
			reservation,
			ending: { kind: 'capture', quantity },
			req,
		})
		if (!captured.ok) {
			const busy = captured.error.code === 'BILLING_BUSY'
			throw refuse(busy ? 503 : 409, captured.error.code, captured.error.message)
		}
		pendingOf(req).delete(reservation)
		return saved
	}
	const afterError: CollectionAfterErrorHook = async ({ req }) => {
		// Outside a transaction nothing undoes a reserve whose write failed: refund it now.
		const pending = [...pendingOf(req)]
		pendingOf(req).clear()
		for (const reservation of pending) {
			await endReservation(req.payload, catalog, { reservation, ending: { kind: 'release' } })
		}
	}
	return {
		field: { name: field, type: 'text', virtual: true, admin: { hidden: true } } as const,
		beforeChange,
		afterChange,
		afterError,
	}
}

/**
 * @description A host collection whose creates pay for their work, with billing's hooks after the
 * host's.
 *
 * @throws { InvariantError } When the collection already has a field named like the charge's.
 */
export function chargedCollection(
	catalog: BillingCatalog,
	collection: CollectionConfig,
	charge: CollectionCharge,
): CollectionConfig {
	const parts = chargeParts(catalog, charge)
	invariant(
		!collection.fields.some((field) => 'name' in field && field.name === parts.field.name),
		`The ${collection.slug} collection already has a ${parts.field.name} field.`,
	)
	const hooks = collection.hooks ?? {}
	return {
		...collection,
		fields: [...collection.fields, parts.field],
		hooks: {
			...hooks,
			beforeChange: [...(hooks.beforeChange ?? []), parts.beforeChange],
			afterChange: [...(hooks.afterChange ?? []), parts.afterChange],
			afterError: [...(hooks.afterError ?? []), parts.afterError],
		},
	}
}
