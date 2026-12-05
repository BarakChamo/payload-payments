/**
 * @description Reservations in the pure model. A reservation holds what a debit drew until its work
 * ends: success keeps all of it or part (a capture), and failure keeps what its policy says,
 * nothing by default (a release, which refunds). A reservation that lapses has failed. Every ending
 * is one outcome entry under `outcome:<reservation>`, and an extension moves the expiry under
 * `extend:`. Nothing here reads or writes storage.
 */

import { invariant } from '@tenets/invariant'
import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'

import type { BillingCatalog } from './catalog.js'
import { roundCredits } from './credits.js'
import { EXTENSION, OUTCOME } from './ledger-types.js'
import type { BalanceState, Draw, FailurePolicy, Hold, LedgerEntry } from './ledger-types.js'
import { applyEntry } from './ledger.js'
import type { FoldCatalog } from './ledger.js'
import { releaseEntry } from './reversal.js'

/** @description Minutes a reservation lasts when neither the call nor its meter says. */
export const RESERVATION_MINUTES = 10

/** @description The longest a reservation may last when the catalog does not say: a day. */
export const MAX_RESERVATION_MINUTES = 1440

/** @description What reading an outcome needs from the catalog: rounding, and meters' unit prices. */
export type OutcomeCatalog = Pick<BillingCatalog, 'integerCredits' | 'meters'>

/** @description When a hold expires: its own expiry, or ten minutes after a legacy hold was made. */
export function holdExpiresAt(hold: Pick<Hold, 'createdAt' | 'expiresAt'>): Date {
	return hold.expiresAt ?? new Date(hold.createdAt.getTime() + RESERVATION_MINUTES * 60_000)
}

/** @description Whether a hold has lapsed by `now`. */
export function holdExpired(hold: Pick<Hold, 'createdAt' | 'expiresAt'>, now: Date): boolean {
	return holdExpiresAt(hold).getTime() <= now.getTime()
}

/** @description The units a failed hold keeps under a policy; no policy releases everything. */
export function keptOnFailure(
	hold: Pick<Hold, 'quantity'>,
	policy: FailurePolicy | undefined,
): number {
	if (policy === undefined || policy === 'release') {
		return 0
	}
	return policy === 'capture' ? hold.quantity : Math.min(hold.quantity, policy.capture)
}

/** @description The draws that return `credits`, latest drawn first, as negative draws. */
function returnedDraws(draws: readonly Draw[], credits: number, catalog: OutcomeCatalog): Draw[] {
	const returned: Draw[] = []
	let left = credits
	// Bounded by the hold's draws.
	for (const draw of draws.toReversed()) {
		if (left <= 0) {
			break
		}
		const amount = roundCredits(catalog, Math.min(draw.credits, left))
		returned.push({ lot: draw.lot, credits: -amount })
		left = roundCredits(catalog, left - amount)
	}
	return returned
}

/**
 * @description The entry that ends a hold keeping `kept` of its units. Nothing kept returns all it
 * drew, all kept captures it, and a part keeps that many units: the allowance covers them first, as
 * it did when they were reserved, then period credits, then lots; what is left returns, latest lot
 * first. A hold the product priced (no meter) keeps all or nothing.
 *
 * @throws { InvariantError } When `kept` is outside the hold, or its meter left the catalog.
 */
export function outcomeEntry(
	catalog: OutcomeCatalog,
	hold: Hold,
	kept: number,
	sequence: number,
	at: Date,
): LedgerEntry {
	invariant(kept >= 0 && kept <= Math.max(hold.quantity, 1), 'A hold keeps part of what it held.')
	const all = hold.meter === undefined ? kept > 0 : kept >= hold.quantity
	if (kept === 0) {
		return releaseEntry(hold, sequence, at)
	}
	const key = `${OUTCOME}${hold.key}`
	const neutral = { quantity: 0, included: 0, periodCredits: 0, purchasedCredits: 0, overage: 0 }
	if (all) {
		return { key, sequence, kind: 'adjustment', createdAt: at, ...neutral, credits: 0, debt: 0 }
	}
	const meter = hold.meter === undefined ? undefined : catalog.meters[hold.meter]
	invariant(meter !== undefined, `Meter ${String(hold.meter)} is not in the catalog.`)
	const includedKept = Math.min(hold.included, kept)
	const creditsKept = Math.min(
		hold.credits,
		roundCredits(catalog, (kept - includedKept) * meter.credits, 'up'),
	)
	const periodKept = Math.min(hold.periodCredits, creditsKept)
	const purchasedKept = roundCredits(catalog, creditsKept - periodKept)
	const purchasedReturned = roundCredits(catalog, hold.purchasedCredits - purchasedKept)
	return {
		key,
		sequence,
		kind: 'usage',
		createdAt: at,
		meter: hold.meter,
		period: hold.period,
		quantity: -(hold.quantity - kept),
		included: -(hold.included - includedKept),
		periodCredits: -roundCredits(catalog, hold.periodCredits - periodKept),
		purchasedCredits: -purchasedReturned,
		draws: returnedDraws(hold.draws, purchasedReturned, catalog),
		overage: 0,
		credits: 0,
		debt: 0,
	}
}

/** @description The entry that moves a held reservation's expiry to `expiresAt`. */
export function extensionEntry(
	hold: Pick<Hold, 'key'>,
	expiresAt: Date,
	sequence: number,
	at: Date,
): LedgerEntry {
	return {
		key: `${EXTENSION}${hold.key}:${String(expiresAt.getTime())}`,
		sequence,
		kind: 'adjustment',
		createdAt: at,
		operation: hold.key,
		reservedUntil: expiresAt,
		quantity: 0,
		included: 0,
		periodCredits: 0,
		purchasedCredits: 0,
		overage: 0,
		credits: 0,
		debt: 0,
	}
}

/**
 * @description The state as if each of these holds had failed under its own policy; nothing is
 * written. Reads use it for holds that lapsed but were not yet settled.
 */
export function withSettled(
	catalog: FoldCatalog & OutcomeCatalog,
	state: BalanceState,
	holds: readonly Hold[],
	at: Date,
): BalanceState {
	let current = state
	// Bounded by the account's open reservations.
	for (const hold of holds) {
		const kept = keptOnFailure(hold, hold.onFailure)
		current = applyEntry(
			catalog,
			current,
			outcomeEntry(catalog, hold, kept, current.sequence + 1, at),
		)
	}
	return current
}

/** @description Terms a reservation call cannot have: too long, or partial for a priced charge. */
export interface InvalidReservation {
	readonly code: 'INVALID_RESERVATION'
	readonly message: string
}

/**
 * @description When a new reservation expires and what it keeps on failure: the call's terms, then
 * its meter's, then billing's defaults (ten minutes, release). A call may ask for at most its
 * meter's `maxTtlMinutes`, a day by default; only a metered reservation can keep part.
 */
export function reservationTerms(
	catalog: Pick<BillingCatalog, 'meters'>,
	request: {
		readonly meter?: string | undefined
		readonly ttlMinutes?: number | undefined
		readonly onFailure?: FailurePolicy | undefined
	},
	now: Date,
): Result<{ readonly expiresAt: Date; readonly onFailure: FailurePolicy }, InvalidReservation> {
	const terms = request.meter === undefined ? undefined : catalog.meters[request.meter]?.reservation
	const longest = terms?.maxTtlMinutes ?? MAX_RESERVATION_MINUTES
	const minutes = request.ttlMinutes ?? terms?.ttlMinutes ?? RESERVATION_MINUTES
	const onFailure = request.onFailure ?? terms?.onFailure ?? 'release'
	if (!Number.isInteger(minutes) || minutes <= 0 || minutes > longest) {
		return err({
			code: 'INVALID_RESERVATION',
			message: `A reservation lasts at most ${String(longest)} minutes.`,
		})
	}
	if (typeof onFailure === 'object' && request.meter === undefined) {
		return err({
			code: 'INVALID_RESERVATION',
			message: 'Only a metered reservation can keep part of what it reserved.',
		})
	}
	return ok({ expiresAt: new Date(now.getTime() + minutes * 60_000), onFailure })
}
