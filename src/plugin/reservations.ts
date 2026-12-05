/**
 * @description The reservation lifecycle on storage. A reservation is the ledger row a reserved
 * debit wrote; it ends once, with one outcome row under `outcome:<reservation>` that keeps all,
 * part or none of what it held, so a capture and a release compete for the same unique key and the
 * loser reads the winner. A reservation that lapsed fails under its policy the first time anything
 * reads it. Expiry is read from the account's folded state, where extensions move it. Every outcome
 * takes the account's next sequence; a capture in a product's own Payload transaction joins it, and
 * that transaction owns the retry if a concurrent write takes the sequence first.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import { APIError } from 'payload'
import type { Payload, PayloadRequest } from 'payload'

import {
	extensionEntry,
	holdExpired,
	holdExpiresAt,
	keptOnFailure,
	outcomeEntry,
	reservationTerms,
} from '../index.js'
import type { BillingCatalog, FailurePolicy, Hold, InvalidReservation } from '../index.js'
import { stateOf } from './balance-state.js'
import { appendOnce, ledgerEntry } from './entries.js'
import type { BillingBusy, LedgerRow } from './entries.js'
import { catalogOf } from './ports.js'

export { ledgerEntry } from './entries.js'

/** @description The key of a reservation's outcome row. */
export function outcomeKey(key: string) {
	return `outcome:${key}`
}

const NOTES = {
	captured: 'Reservation captured',
	released: 'Reservation released',
	expired: 'Reservation expired',
} as const

/** @description Where a reservation stands. */
export type ReservationStatus = 'held' | 'captured' | 'released' | 'expired'

/** @description A reservation as callers read it. */
export interface Reservation {
	/** @description The reservation's key, `hold:<digest>`. */
	readonly id: string
	readonly account: string
	/** @description The caller's operation key the reservation was made for. */
	readonly operation: string
	/** @description The meter it reserved units of; absent for a cost the product priced. */
	readonly meter?: string | undefined
	readonly quantity: number
	/** @description Credits it held. */
	readonly credits: number
	readonly status: ReservationStatus
	/** @description Units its ending kept: all of them for a capture, none for a refund. */
	readonly capturedQuantity: number
	readonly expiresAt: Date
	readonly onFailure: FailurePolicy
}

/** @description Why a reservation could not be ended or extended. */
export type ReservationError =
	| InvalidReservation
	| BillingBusy
	| {
			readonly code: 'UNKNOWN_RESERVATION' | 'RESERVATION_ENDED'
			readonly message: string
	  }

const unknown = {
	code: 'UNKNOWN_RESERVATION' as const,
	message: 'No such reservation.',
}
const ended = {
	code: 'RESERVATION_ENDED' as const,
	message: 'The reservation has already ended.',
}

/** @description Units an outcome row kept of the reservation it ended. */
function keptBy(row: LedgerRow, outcome: LedgerRow): number {
	return outcome.kind === 'adjustment' ? row.quantity : row.quantity + outcome.quantity
}

/** @description A reservation from its row, its outcome if it ended, and its hold if it did not. */
function viewOf(
	row: LedgerRow,
	outcome: LedgerRow | undefined,
	hold: Hold | undefined,
): Reservation {
	const base = {
		id: row.key,
		account: row.account,
		operation: row.operation ?? '',
		quantity: row.quantity,
		credits: row.periodCredits + row.purchasedCredits,
		expiresAt: holdExpiresAt(hold ?? { createdAt: row.createdAt, expiresAt: row.reservedUntil }),
		onFailure: row.onFailure ?? 'release',
		...(row.meter === undefined ? {} : { meter: row.meter }),
	}
	if (outcome === undefined) {
		return { ...base, status: 'held', capturedQuantity: 0 }
	}
	const kept = keptBy(row, outcome)
	const captured = outcome.kind === 'adjustment' || kept > 0
	let status: ReservationStatus = captured ? 'captured' : 'released'
	if (outcome.note === NOTES.expired) {
		status = 'expired'
	}
	return { ...base, status, capturedQuantity: kept }
}

/** @description The reservation row with this key, if the key names one. */
async function reservationRow(payload: Payload, key: string, req?: PayloadRequest) {
	const row = await ledgerEntry(payload, key, req)
	return row?.operation === undefined ? undefined : row
}

/** @description The reservation's hold in its account's state; absent once it ended. */
async function holdOf(
	payload: Payload,
	catalog: BillingCatalog,
	row: LedgerRow,
	req?: PayloadRequest,
): Promise<Hold | undefined> {
	const state = await stateOf(payload, catalog, row.account, req)
	return state.holds[row.key]
}

/**
 * @description Writes the reservation's outcome keeping `kept` units, once. When another outcome got
 * there first, it is returned as written, for the caller to compare.
 */
async function endHold(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly row: LedgerRow
		readonly hold: Hold
		readonly kept: number
		readonly note: string
		readonly req?: PayloadRequest | undefined
	},
): Promise<Result<LedgerRow, BillingBusy>> {
	const entry = outcomeEntry(catalog, input.hold, input.kept, 0, new Date())
	const appended = await appendOnce(payload, {
		accountId: input.row.account,
		req: input.req,
		data: {
			key: entry.key,
			kind: entry.kind,
			meter: entry.meter ?? null,
			period: entry.period ?? null,
			quantity: entry.quantity,
			included: entry.included,
			periodCredits: entry.periodCredits,
			purchasedCredits: entry.purchasedCredits,
			credits: 0,
			...(entry.draws === undefined ? {} : { draws: entry.draws }),
			note: input.note,
		},
	})
	if (!appended.ok) {
		return appended
	}
	const written = appended.value.row ?? (await ledgerEntry(payload, entry.key, input.req))
	return written === undefined
		? err({ code: 'BILLING_BUSY', message: 'Billing is busy.' })
		: ok(written)
}

/**
 * @description A reservation now. One that lapsed is failed under its policy first, which writes its
 * outcome; `now` sets the clock that decides it.
 */
export async function reservationOf(
	payload: Payload,
	catalog: BillingCatalog,
	key: string,
	now: Date = new Date(),
	req?: PayloadRequest,
): Promise<Reservation | undefined> {
	const row = await reservationRow(payload, key, req)
	if (row === undefined) {
		return undefined
	}
	const outcome = await ledgerEntry(payload, outcomeKey(key), req)
	if (outcome !== undefined) {
		return viewOf(row, outcome, undefined)
	}
	const hold = await holdOf(payload, catalog, row, req)
	if (hold === undefined || !holdExpired(hold, now)) {
		return viewOf(row, undefined, hold)
	}
	const settled = await endHold(payload, catalog, {
		row,
		hold,
		kept: keptOnFailure(hold, hold.onFailure),
		note: NOTES.expired,
		req,
	})
	return settled.ok ? viewOf(row, settled.value, undefined) : viewOf(row, undefined, hold)
}

/**
 * @description Fails a lapsed hold under its policy, as a balance read finds it. Returns nothing:
 * a lost race means another reader wrote the same outcome.
 */
export async function expireHold(payload: Payload, catalog: BillingCatalog, hold: Hold) {
	const row = await reservationRow(payload, hold.key)
	if (row !== undefined) {
		await endHold(payload, catalog, {
			row,
			hold,
			kept: keptOnFailure(hold, hold.onFailure),
			note: NOTES.expired,
		})
	}
}

/** @description How a caller wants a reservation to end. */
export type Ending =
	| { readonly kind: 'capture'; readonly quantity?: number | undefined }
	| { readonly kind: 'release' }
	| { readonly kind: 'fail' }

/** @description The units an ending keeps of a hold, or why it cannot. */
function keptFor(hold: Hold, ending: Ending): Result<number, InvalidReservation> {
	if (ending.kind === 'release') {
		return ok(0)
	}
	if (ending.kind === 'fail') {
		return ok(keptOnFailure(hold, hold.onFailure))
	}
	const quantity = ending.quantity ?? hold.quantity
	if (ending.quantity !== undefined && hold.meter === undefined) {
		return err({
			code: 'INVALID_RESERVATION',
			message: 'Only a metered reservation can be captured in part.',
		})
	}
	if (!Number.isFinite(quantity) || quantity <= 0 || quantity > hold.quantity) {
		return err({
			code: 'INVALID_RESERVATION',
			message: `Capture between 1 and ${String(hold.quantity)} units.`,
		})
	}
	return ok(quantity)
}

/**
 * @description Ends a reservation once: a capture keeps all or `quantity` of it, a release refunds
 * it, and a failure keeps what its policy says. Repeating the same ending replays it; a different
 * ending after it ended is `RESERVATION_ENDED`. With `account`, a reservation of another account is
 * `UNKNOWN_RESERVATION`, as one that does not exist.
 */
export async function endReservation(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly reservation: string
		readonly ending: Ending
		readonly account?: string | undefined
		readonly req?: PayloadRequest | undefined
		readonly now?: Date | undefined
	},
): Promise<Result<Reservation, ReservationError>> {
	const current = await reservationOf(payload, catalog, input.reservation, input.now, input.req)
	if (current === undefined || (input.account !== undefined && current.account !== input.account)) {
		return err(unknown)
	}
	const row = await reservationRow(payload, input.reservation, input.req)
	const hold = row === undefined ? undefined : await holdOf(payload, catalog, row, input.req)
	if (current.status !== 'held' || row === undefined || hold === undefined) {
		return sameEnding(current, input.ending) ? ok(current) : err(ended)
	}
	const kept = keptFor(hold, input.ending)
	if (!kept.ok) {
		return kept
	}
	const note = kept.value > 0 ? NOTES.captured : NOTES.released
	const written = await endHold(payload, catalog, {
		row,
		hold,
		kept: kept.value,
		note,
		req: input.req,
	})
	if (!written.ok) {
		return written
	}
	const result = viewOf(row, written.value, undefined)
	return result.capturedQuantity === kept.value && result.status !== 'expired'
		? ok(result)
		: err(ended)
}

/** @description Whether a reservation that already ended ended the way this ending asks. */
function sameEnding(current: Reservation, ending: Ending): boolean {
	if (current.status === 'expired') {
		return false
	}
	if (ending.kind === 'release') {
		return current.status === 'released'
	}
	if (ending.kind === 'fail') {
		return current.capturedQuantity === keptOnFailure(current, current.onFailure)
	}
	return (
		current.status === 'captured' &&
		current.capturedQuantity === (ending.quantity ?? current.quantity)
	)
}

/**
 * @description Moves a held reservation's expiry to `ttlMinutes` from now, within its meter's
 * longest. A reservation that ended, or lapsed before the extension, is `RESERVATION_ENDED`.
 */
export async function extendReservation(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly reservation: string
		readonly ttlMinutes: number
		readonly account?: string | undefined
	},
): Promise<Result<Reservation, ReservationError>> {
	const now = new Date()
	const current = await reservationOf(payload, catalog, input.reservation, now)
	if (current === undefined || (input.account !== undefined && current.account !== input.account)) {
		return err(unknown)
	}
	const row = await reservationRow(payload, input.reservation)
	if (current.status !== 'held' || row === undefined) {
		return err(ended)
	}
	const terms = reservationTerms(catalog, { meter: row.meter, ttlMinutes: input.ttlMinutes }, now)
	if (!terms.ok) {
		return terms
	}
	const extension = extensionEntry(row, terms.value.expiresAt, 0, now)
	const appended = await appendOnce(payload, {
		accountId: row.account,
		data: {
			key: extension.key,
			kind: 'adjustment',
			operation: row.key,
			reservedUntil: terms.value.expiresAt,
			credits: 0,
			note: 'Reservation extended',
		},
	})
	if (!appended.ok) {
		return appended
	}
	const after = await reservationOf(payload, catalog, input.reservation, now)
	return after?.status === 'held' ? ok(after) : err(ended)
}

/**
 * @description Captures the reservation the operation made, in the request's transaction, so the
 * capture commits with the result it pays for.
 *
 * @throws { APIError } 409 when the reservation does not exist, is for another operation, or ended
 *   another way; 503 when billing stayed busy.
 */
export async function captureReservation(req: PayloadRequest, operation: string, key: string) {
	const catalog = catalogOf(req.payload)
	const row = await reservationRow(req.payload, key, req)
	if (row?.operation !== operation) {
		throw new APIError('The reservation has expired or is invalid.', 409)
	}
	const captured = await endReservation(req.payload, catalog, {
		reservation: key,
		ending: { kind: 'capture' },
		req,
	})
	if (!captured.ok) {
		throw new APIError(
			captured.error.code === 'BILLING_BUSY'
				? captured.error.message
				: 'The reservation has expired or is invalid.',
			captured.error.code === 'BILLING_BUSY' ? 503 : 409,
		)
	}
}
