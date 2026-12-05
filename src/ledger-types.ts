/**
 * @description The ledger's vocabulary: the entries storage persists, the lots and holds the fold
 * derives from them, and the balance state an account folds to. Shared by the fold, lot selection,
 * reversals and the snapshot schema.
 */

/** @description Credits taken from (positive) or returned to (negative) one lot. */
export interface Draw {
	readonly lot: string
	readonly credits: number
}

/** @description A lot an entry issues: its own type and expiry. */
export interface IssuedLot {
	readonly type: string
	readonly credits: number
	readonly expiresAt?: Date | undefined
}

/** @description The kinds of ledger entry. */
export type EntryKind =
	| 'usage'
	| 'purchase'
	| 'adjustment'
	| 'spend'
	| 'expiry'
	| 'reversal'
	| 'dispute'
	| 'review'

/**
 * @description One persisted ledger entry as the fold reads it. Credits in carry their `lots`;
 * spends, removals, expiries and reversals carry their `draws`; a reservation's release carries
 * neither, because it returns what the reservation drew.
 */
export interface LedgerEntry {
	readonly key: string
	/** @description Per-account position, gapless from 1; the fold applies entries in this order. */
	readonly sequence: number
	readonly kind: EntryKind
	readonly createdAt: Date
	/** @description Set on a reservation: the caller's operation key. */
	readonly operation?: string | undefined
	readonly meter?: string | undefined
	readonly quantity: number
	readonly period?: string | undefined
	readonly included: number
	readonly periodCredits: number
	readonly purchasedCredits: number
	readonly overage: number
	/** @description Credits in (purchase, adjustment) or a spend's cost; negative removes credits. */
	readonly credits: number
	readonly lots?: readonly IssuedLot[] | undefined
	readonly draws?: readonly Draw[] | undefined
	/** @description The payment a credit-in, reversal, dispute or review entry belongs to. */
	readonly payment?: string | undefined
	/** @description Debt a reversal adds because the credits were already spent. */
	readonly debt: number
	readonly dispute?: 'opened' | 'won' | 'lost' | undefined
	/** @description On a review entry, whether staff review froze the payment's lots or released them. */
	readonly review?: 'held' | 'released' | undefined
	/**
	 * @description On a reservation, when it expires; on an extension, its new expiry. A reservation
	 * without one expires ten minutes after it was made.
	 */
	readonly reservedUntil?: Date | undefined
	/** @description On a reservation: what failing it, or letting it expire, keeps. */
	readonly onFailure?: FailurePolicy | undefined
}

/**
 * @description What a reservation keeps when its work fails or it expires: nothing (`release`, a
 * refund), everything it reserved (`capture`), or this many of its units.
 */
export type FailurePolicy = 'release' | 'capture' | { readonly capture: number }

/** @description A lot of credits and what is left of it. */
export interface Lot {
	readonly id: string
	readonly type: string
	readonly credits: number
	readonly remaining: number
	/** @description Credits written off by expiry. */
	readonly expired: number
	readonly createdAt: Date
	readonly expiresAt?: Date | undefined
	readonly payment?: string | undefined
}

/** @description A reservation not yet captured or released. */
export interface Hold {
	readonly key: string
	readonly operation: string
	readonly createdAt: Date
	readonly meter?: string | undefined
	readonly period?: string | undefined
	readonly quantity: number
	readonly included: number
	readonly periodCredits: number
	readonly purchasedCredits: number
	readonly day: string
	readonly credits: number
	readonly draws: readonly Draw[]
	/** @description When it expires; absent on holds written before reservations carried one. */
	readonly expiresAt?: Date | undefined
	/** @description What failing it keeps; absent means `release`. */
	readonly onFailure?: FailurePolicy | undefined
}

/** @description Usage within one allowance period. */
export interface PeriodTotals {
	readonly credits: number
	readonly included: Readonly<Record<string, number>>
}

/** @description An account's balance after folding its ledger up to `sequence`. */
export interface BalanceState {
	readonly sequence: number
	readonly lots: readonly Lot[]
	readonly debt: number
	readonly disputed: readonly string[]
	/** @description Payments whose lots are frozen for staff review, such as after a fraud warning. */
	readonly reviewing: readonly string[]
	readonly holds: Readonly<Record<string, Hold>>
	/** @description Usage by period key; only the latest periods are kept. */
	readonly periods: Readonly<Record<string, PeriodTotals>>
	/** @description Units used by UTC day and meter; only today and yesterday are kept. */
	readonly daily: Readonly<Record<string, Readonly<Record<string, number>>>>
}

/** @description The state of an account with no ledger entries. */
export const EMPTY_BALANCE: BalanceState = {
	sequence: 0,
	lots: [],
	debt: 0,
	disputed: [],
	reviewing: [],
	holds: {},
	periods: {},
	daily: {},
}

/** @description The key prefix of a reservation's outcome: `outcome:<reservation key>`. */
export const OUTCOME = 'outcome:'

/**
 * @description The key prefix of a reservation's extension. The extension names the reservation in
 * `operation` and its new expiry in `reservedUntil`.
 */
export const EXTENSION = 'extend:'

/** @description The UTC day an instant falls on, as `YYYY-MM-DD`. */
export function dayOf(date: Date): string {
	return date.toISOString().slice(0, 10)
}

/** @description The stable id of the `index`th lot an entry issues. */
export function lotId(entryKey: string, index: number): string {
	return `${entryKey}#${String(index)}`
}
