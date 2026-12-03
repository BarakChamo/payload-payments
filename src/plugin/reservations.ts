/**
 * @description Append-only reservation outcomes. A capture and a release compete for the same
 * unique ledger key. Both take the account's next sequence; a release carries no draws because the
 * fold returns exactly what the reservation drew. Product writes capture in their own Payload
 * transaction, which owns the retry if a concurrent write takes the sequence first.
 */
import { APIError } from 'payload'
import type { Payload, PayloadRequest } from 'payload'

import { appendOnce, ledgerEntry } from './entries.js'
import type { LedgerRow } from './entries.js'

export { ledgerEntry } from './entries.js'

/** @description Reservations not captured within ten minutes are returned on the next access. */
export const expired = (row: Pick<LedgerRow, 'createdAt'>, now = Date.now()) =>
	row.createdAt.getTime() + 10 * 60_000 <= now

export function outcomeKey(key: string) {
	return `outcome:${key}`
}

/**
 * @description Returns a reservation to what it drew from, once, unless it was captured.
 *
 * @returns Whether the reservation ends released (true) rather than captured.
 */
export async function releaseReservation(payload: Payload, row: LedgerRow): Promise<boolean> {
	const appended = await appendOnce(payload, {
		accountId: row.account,
		data: {
			key: outcomeKey(row.key),
			kind: 'usage',
			period: row.period ?? null,
			meter: row.meter ?? null,
			quantity: -row.quantity,
			included: -row.included,
			periodCredits: -row.periodCredits,
			purchasedCredits: -row.purchasedCredits,
			note: 'Reservation released',
		},
	})
	if (!appended.ok) {
		throw new APIError(appended.error.message, 503)
	}
	return appended.value.row === undefined || appended.value.row.kind === 'usage'
}

/** @description Capture the matching reservation in the same transaction that persists the result. */
export async function captureReservation(req: PayloadRequest, operation: string, key: string) {
	const row = await ledgerEntry(req.payload, key, req)
	if (!row || row.operation !== operation || expired(row)) {
		throw new APIError('The reservation has expired or is invalid.', 409)
	}
	const appended = await appendOnce(req.payload, {
		accountId: row.account,
		req,
		data: { key: outcomeKey(key), kind: 'adjustment', credits: 0, note: 'Reservation captured' },
	})
	if (!appended.ok) {
		throw new APIError(appended.error.message, 503)
	}
	if (appended.value.row !== undefined && appended.value.row.kind !== 'adjustment') {
		throw new APIError('The reservation has expired or is invalid.', 409)
	}
}
