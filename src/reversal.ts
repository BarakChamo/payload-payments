/**
 * @description Undoing credits: what refunding or charging back a share of a payment removes from
 * its lots and records as debt, and the entry that releases a reservation, which reads can fold
 * without writing it.
 */

import { invariant } from '@tenets/invariant'

import type { BillingCatalog } from './catalog.js'
import { roundCredits } from './credits.js'
import { OUTCOME } from './ledger-types.js'
import type { BalanceState, Draw, Hold, LedgerEntry } from './ledger-types.js'
import { applyEntry } from './ledger.js'
import type { FoldCatalog } from './ledger.js'
import { drawFrom, spendableLots } from './lots.js'

/** @description The entry that releases a reservation: everything it took, returned. */
export function releaseEntry(hold: Hold, sequence: number, at: Date): LedgerEntry {
	return {
		key: `${OUTCOME}${hold.key}`,
		sequence,
		kind: 'usage',
		createdAt: at,
		meter: hold.meter,
		period: hold.period,
		quantity: -hold.quantity,
		included: -hold.included,
		periodCredits: -hold.periodCredits,
		purchasedCredits: -hold.purchasedCredits,
		overage: 0,
		credits: 0,
		debt: 0,
	}
}

/** @description The state as if these reservations had been released; nothing is written. */
export function withReleased(
	catalog: FoldCatalog,
	state: BalanceState,
	holds: readonly Hold[],
	at: Date,
): BalanceState {
	let current = state
	// Bounded by the account's open reservations.
	for (const hold of holds) {
		current = applyEntry(catalog, current, releaseEntry(hold, current.sequence + 1, at))
	}
	return current
}

/** @description What a reversal removes, and what it writes off or records as debt. */
export interface Reversal {
	readonly draws: readonly Draw[]
	readonly debt: number
	/** @description Spent credits the seller writes off. */
	readonly absorbed: number
}

/**
 * @description Reverses `fraction` of a payment's credits: each of its lots loses that share of its
 * original credits, rounded up for the seller. Credits that expired are not owed back. Credits that
 * were spent are absorbed, or, under the `debt` policy, taken from the account's other lots and
 * recorded as debt for whatever those cannot cover.
 *
 * @throws { InvariantError } When `fraction` is outside (0, 1].
 */
export function reversalOf(
	catalog: Pick<BillingCatalog, 'integerCredits' | 'creditTypes' | 'reversals'>,
	state: BalanceState,
	input: {
		readonly payment: string
		readonly fraction: number
		readonly cause: 'refund' | 'chargeback'
		readonly now: Date
	},
): Reversal {
	invariant(input.fraction > 0 && input.fraction <= 1, 'A reversal reverses part of a payment.')
	const owned = state.lots.filter((lot) => lot.payment === input.payment)
	let spent = 0
	const draws: Draw[] = []
	// Bounded by the lots one payment issued.
	for (const lot of owned) {
		const target = roundCredits(catalog, lot.credits * input.fraction, 'up')
		const removed = roundCredits(catalog, Math.min(target, Math.max(0, lot.remaining)))
		const lapsed = Math.min(lot.expired, target - removed)
		spent = roundCredits(catalog, spent + Math.max(0, target - removed - lapsed))
		if (removed > 0) {
			draws.push({ lot: lot.id, credits: removed })
		}
	}
	if (catalog.reversals[input.cause] === 'absorb' || spent === 0) {
		return { draws, debt: 0, absorbed: spent }
	}
	const ownedIds = new Set(owned.map((lot) => lot.id))
	const others = spendableLots(catalog, state, input.now).filter((lot) => !ownedIds.has(lot.id))
	const covered = drawFrom(catalog, others, spent)
	return { draws: [...draws, ...covered.draws], debt: covered.short, absorbed: 0 }
}
