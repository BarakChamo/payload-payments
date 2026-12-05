/**
 * @description Debits against the credit ledger. A debit is either metered (`meter` × `quantity`,
 * priced by the catalog, with allowances, daily quotas and overage) or priced by the product
 * (`credits`, for items whose price is data the catalog cannot know). Both are paid by the same
 * waterfall, happen once per idempotency key, and take the account's next sequence, so concurrent
 * debits serialize and the loser re-reads before deciding what the account can afford.
 */

import { createHash } from 'node:crypto'

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload, PayloadRequest } from 'payload'

import {
	actionAccess,
	allocate,
	allocateCredits,
	reservationTerms,
	roundCredits,
} from '../index.js'
import type {
	Allocation,
	BillingCatalog,
	FailurePolicy,
	InsufficientCredits,
	InvalidReservation,
} from '../index.js'
import type { Account } from './accounts.js'
import { balanceOf } from './balance.js'
import type { Balance } from './balance.js'
import { APPEND_ATTEMPTS, insertAt, ledgerEntry, ledgerRow } from './entries.js'
import type { LedgerRow, RowData } from './entries.js'
import { slugsOf } from './ports.js'
import { reservationOf } from './reservations.js'
import { policyText } from './rows.js'

export { balanceOf } from './balance.js'

/** @description A debit priced by a catalog meter. */
interface MeterCharge {
	readonly meter: string
	readonly quantity: number
}

/** @description A debit the product priced; it never touches meter allowances or overage. */
interface PricedCharge {
	readonly credits: number
	/** @description What was bought, as the account's history shows it. */
	readonly label: string
}

/** @description One debit's request, already authorized. */
export type DebitRequest = (MeterCharge | PricedCharge) & {
	readonly account: Account
	/** @description The caller's idempotency key; a repeat returns the first result. */
	readonly key: string
	/** @description Holds the debit until it is captured, released or failed, or it lapses. */
	readonly reserve?: boolean
	/** @description A reservation's lifetime; its meter's `reservation.ttlMinutes`, or 10, by default. */
	readonly ttlMinutes?: number | undefined
	/** @description What a reservation keeps if it fails or lapses; its meter's, or `release`. */
	readonly onFailure?: FailurePolicy | undefined
	/**
	 * @description Whether the account's subscription provider bills overage for it; it also needs
	 * paid coverage now.
	 */
	readonly overageBilling: boolean
	/**
	 * @description The Payload request whose transaction the debit joins, so it commits or rolls
	 * back with the request's own writes. Inside a transaction a lost race is not retried: the
	 * transaction fails, and its owner retries.
	 */
	readonly req?: PayloadRequest | undefined
}

/** @description A debit's outcome; `replayed` marks a repeated key. */
export interface DebitResult {
	readonly allocation: Allocation
	readonly reservation?: string
	readonly replayed: boolean
}

export type DebitError =
	| InsufficientCredits
	| InvalidReservation
	| {
			readonly code:
				| 'FEATURE_LOCKED'
				| 'QUOTA_EXHAUSTED'
				| 'UNKNOWN_METER'
				| 'KEY_CONFLICT'
				| 'BILLING_BUSY'
			readonly message: string
	  }

const isMeter = (request: DebitRequest): request is DebitRequest & MeterCharge => 'meter' in request

async function attemptKey(
	payload: Payload,
	catalog: BillingCatalog,
	request: DebitRequest,
): Promise<string> {
	if (request.reserve !== true) {
		return request.key
	}
	const past = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 1,
		sort: '-sequence',
		pagination: false,
		where: { operation: { equals: request.key } },
		overrideAccess: true,
		...(request.req === undefined ? {} : { req: request.req }),
	})
	const last = past.docs[0] === undefined ? undefined : ledgerRow.parse(past.docs[0])
	if (last) {
		// Reading the reservation fails it under its policy if it lapsed. Only one that ended keeping
		// nothing frees the operation for a new reservation; any other is replayed.
		const current = await reservationOf(payload, catalog, last.key, new Date(), request.req)
		const refunded =
			current !== undefined && current.status !== 'held' && current.capturedQuantity === 0
		if (!refunded) {
			return last.key
		}
	}
	const digest = createHash('sha256')
		.update(JSON.stringify([request.key, last?.key]))
		.digest('hex')
	return `hold:${digest}`
}

/** @description The first result for a key, or a conflict when the key paid for something else. */
function replay(
	catalog: BillingCatalog,
	previous: LedgerRow,
	request: DebitRequest,
	key: string,
): Result<DebitResult, DebitError> {
	const same = isMeter(request)
		? previous.kind === 'usage' &&
			previous.meter === request.meter &&
			previous.quantity === request.quantity
		: previous.kind === 'spend' &&
			previous.offer === undefined &&
			previous.credits === roundCredits(catalog, request.credits, 'up')
	if (previous.account !== request.account.id || !same) {
		return err({
			code: 'KEY_CONFLICT',
			message: 'This operation already belongs to a different billing request.',
		})
	}
	const { included, periodCredits, purchasedCredits, overage } = previous
	return ok({
		allocation: { included, periodCredits, purchasedCredits, overage, draws: previous.draws ?? [] },
		replayed: true,
		...(request.reserve === true ? { reservation: key } : {}),
	})
}

/** @description Prices and pays a request against the balance, or says why it cannot. */
function charge(
	catalog: BillingCatalog,
	balance: Balance,
	request: DebitRequest,
	now: Date,
): Result<
	{
		readonly allocation: Allocation
		readonly data: Pick<RowData, 'kind' | 'meter' | 'quantity' | 'credits' | 'label'> & {
			readonly kind: 'usage' | 'spend'
		}
	},
	DebitError
> {
	const funds = {
		creditGrant: balance.plan.confirmedCredits,
		plan: balance.plan.plan,
		used: balance.used,
		lots: balance.lots,
	}
	if (!isMeter(request)) {
		const paid = allocateCredits(catalog, funds, request.credits)
		if (!paid.ok) {
			return paid
		}
		const allocation = { ...paid.value, included: 0, overage: 0 }
		return ok({
			allocation,
			data: {
				kind: 'spend' as const,
				credits: roundCredits(catalog, request.credits, 'up'),
				label: request.label,
			},
		})
	}
	const permission = actionAccess(
		catalog,
		balance.plan.plan,
		request.meter,
		balance.daily[request.meter] ?? 0,
		request.quantity,
		{ now, features: balance.access.features },
	)
	if (permission.code !== 'AVAILABLE') {
		return err(permission)
	}
	const allocation = allocate(catalog, {
		...funds,
		canBillOverage:
			request.reserve !== true && request.overageBilling && balance.plan.subscription !== undefined,
		meter: request.meter,
		quantity: request.quantity,
	})
	if (!allocation.ok) {
		return allocation
	}
	return ok({
		allocation: allocation.value,
		data: { kind: 'usage' as const, meter: request.meter, quantity: request.quantity },
	})
}

async function tryDebit(
	payload: Payload,
	catalog: BillingCatalog,
	request: DebitRequest,
): Promise<Result<DebitResult, DebitError> | undefined> {
	const now = new Date()
	const { req } = request
	// Inside a transaction a lapsed hold is counted as failed without writing its outcome.
	const balance = await balanceOf(payload, catalog, request.account.id, now, req === undefined, req)
	const terms =
		request.reserve === true
			? reservationTerms(
					catalog,
					{
						meter: isMeter(request) ? request.meter : undefined,
						ttlMinutes: request.ttlMinutes,
						onFailure: request.onFailure,
					},
					now,
				)
			: undefined
	if (terms !== undefined && !terms.ok) {
		return terms
	}
	const key = await attemptKey(payload, catalog, request)
	const previous = await ledgerEntry(payload, key, req)
	if (previous) {
		return replay(catalog, previous, request, key)
	}
	const charged = charge(catalog, balance, request, now)
	if (!charged.ok) {
		return charged
	}
	const { draws, ...amounts } = charged.value.allocation
	const written = await insertAt(payload, {
		accountId: request.account.id,
		sequence: balance.revision + 1,
		req,
		data: {
			...charged.value.data,
			...amounts,
			draws,
			key,
			period: balance.period.key,
			...(terms === undefined
				? {}
				: {
						operation: request.key,
						reservedUntil: terms.value.expiresAt,
						onFailure: policyText(terms.value.onFailure),
					}),
		},
	})
	if (written === 'conflict') {
		return undefined
	}
	return ok({
		allocation: charged.value.allocation,
		replayed: false,
		...(request.reserve === true ? { reservation: key } : {}),
	})
}

/**
 * @description Pays for one debit, once per key. A repeated key returns the first allocation, or
 * `KEY_CONFLICT` when it paid for a different request. `BILLING_BUSY` means the account's sequence
 * stayed contended through every retry; the caller may retry with the same key.
 */
export async function debit(
	payload: Payload,
	catalog: BillingCatalog,
	request: DebitRequest,
): Promise<Result<DebitResult, DebitError>> {
	if (isMeter(request) && !catalog.meters[request.meter]) {
		return err({ code: 'UNKNOWN_METER', message: 'Unknown meter.' })
	}
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const result = await tryDebit(payload, catalog, request)
		if (result !== undefined) {
			return result
		}
	}
	return err({ code: 'BILLING_BUSY', message: 'Billing is busy. Retry the conversion.' })
}
