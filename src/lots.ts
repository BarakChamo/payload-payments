/**
 * @description Credit lots: issuing them with their type's expiry, choosing which an account can
 * spend and in what order (ascending type priority, then soonest expiry, then oldest), drawing
 * credits from them, reporting balances per type, and finding what has expired.
 */

import type { BillingCatalog } from './catalog.js'
import { roundCredits } from './credits.js'
import type { BalanceState, Draw, IssuedLot, Lot } from './ledger-types.js'

const DAY_MS = 86_400_000

/** @description Lots for credits issued at `now`, each expiring as its type declares. */
export function issueLots(
	catalog: Pick<BillingCatalog, 'creditTypes'>,
	grants: Readonly<Record<string, number>>,
	now: Date,
): readonly IssuedLot[] {
	const lots: IssuedLot[] = []
	// Bounded by the catalog's credit types.
	for (const [type, credits] of Object.entries(grants)) {
		const days = catalog.creditTypes[type]?.expiresAfterDays
		if (credits > 0) {
			lots.push(
				days === undefined
					? { type, credits }
					: { type, credits, expiresAt: new Date(now.getTime() + days * DAY_MS) },
			)
		}
	}
	return lots
}

/** @description Whether a lot can be spent at `now`. */
function isOpen(state: BalanceState, lot: Lot, now: Date): boolean {
	return (
		lot.remaining > 0 &&
		(lot.expiresAt === undefined || lot.expiresAt > now) &&
		(lot.payment === undefined ||
			!(state.disputed.includes(lot.payment) || state.reviewing.includes(lot.payment)))
	)
}

/** @description When a lot expires; never-expiring lots sort last. */
const expiryOf = (lot: Lot) => lot.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY

/**
 * @description The lots an account can spend at `now`, in the order they are spent: ascending type
 * priority, then soonest expiry (never-expiring last), then oldest first.
 */
export function spendableLots(
	catalog: Pick<BillingCatalog, 'creditTypes'>,
	state: BalanceState,
	now: Date,
): readonly Lot[] {
	const priority = (lot: Lot) => catalog.creditTypes[lot.type]?.priority ?? 0
	return state.lots
		.filter((lot) => isOpen(state, lot, now))
		.toSorted(
			(left, right) =>
				priority(left) - priority(right) ||
				expiryOf(left) - expiryOf(right) ||
				left.createdAt.getTime() - right.createdAt.getTime(),
		)
}

/**
 * @description Takes up to `credits` from lots in order; returns the draws and what was not
 * covered.
 */
export function drawFrom(
	catalog: Pick<BillingCatalog, 'integerCredits'>,
	lots: readonly Pick<Lot, 'id' | 'remaining'>[],
	credits: number,
): { readonly draws: readonly Draw[]; readonly short: number } {
	const draws: Draw[] = []
	let left = roundCredits(catalog, credits)
	// Bounded by the account's lots.
	for (const lot of lots) {
		if (left <= 0) {
			break
		}
		const taken = roundCredits(catalog, Math.min(left, lot.remaining))
		if (taken > 0) {
			draws.push({ lot: lot.id, credits: taken })
			left = roundCredits(catalog, left - taken)
		}
	}
	return { draws, short: Math.max(0, left) }
}

/** @description The credits left across lots. */
function remainingOf(lots: readonly Lot[]): number {
	let total = 0
	for (const lot of lots) {
		total += lot.remaining
	}
	return total
}

/** @description One credit type's spendable credits and its next expiry. */
export interface TypeBalance {
	readonly type: string
	readonly label: string
	readonly credits: number
	readonly nextExpiry: { readonly at: Date; readonly credits: number } | null
}

function nextExpiryOf(
	catalog: Pick<BillingCatalog, 'integerCredits'>,
	lots: readonly Lot[],
): TypeBalance['nextExpiry'] {
	let first: Date | undefined
	for (const lot of lots) {
		if (lot.expiresAt !== undefined && (first === undefined || lot.expiresAt < first)) {
			first = lot.expiresAt
		}
	}
	if (first === undefined) {
		return null
	}
	const at = first.getTime()
	const expiring = lots.filter((lot) => lot.expiresAt?.getTime() === at)
	return { at: first, credits: roundCredits(catalog, remainingOf(expiring)) }
}

/** @description Credits spendable now, per credit type, with each type's next expiry. */
export function balancesByType(
	catalog: Pick<BillingCatalog, 'creditTypes' | 'integerCredits'>,
	state: BalanceState,
	now: Date,
): readonly TypeBalance[] {
	const open = spendableLots(catalog, state, now)
	return Object.entries(catalog.creditTypes).map(([type, definition]) => {
		const lots = open.filter((lot) => lot.type === type)
		return {
			type,
			label: definition.label,
			credits: roundCredits(catalog, remainingOf(lots)),
			nextExpiry: nextExpiryOf(catalog, lots),
		}
	})
}

/** @description Credits still sitting in expired lots, each with the key that writes it off once. */
export function dueExpiries(
	state: BalanceState,
	now: Date,
): readonly { readonly key: string; readonly lot: string; readonly credits: number }[] {
	return state.lots
		.filter((lot) => lot.remaining > 0 && lot.expiresAt !== undefined && lot.expiresAt <= now)
		.map((lot) => ({
			// Each write-off is keyed by what had already expired, so a replay writes it once and
			// Credits returned to the lot later are written off by a second, distinct entry.
			key: `expire:${lot.id}:${String(lot.expired)}`,
			lot: lot.id,
			credits: lot.remaining,
		}))
}

/** @description Lots after draws: `remaining` falls, and for an expiry `expired` rises too. */
export function applyDraws(
	catalog: Pick<BillingCatalog, 'integerCredits'>,
	lots: readonly Lot[],
	draws: readonly Draw[],
	field: 'remaining' | 'expired',
): readonly Lot[] {
	const totals = new Map<string, number>()
	for (const draw of draws) {
		totals.set(draw.lot, (totals.get(draw.lot) ?? 0) + draw.credits)
	}
	const next: Lot[] = []
	// Bounded by the account's lots.
	for (const lot of lots) {
		const taken = totals.get(lot.id)
		if (taken === undefined) {
			next.push(lot)
		} else {
			next.push({
				...lot,
				remaining: roundCredits(catalog, lot.remaining - taken),
				expired: field === 'expired' ? roundCredits(catalog, lot.expired + taken) : lot.expired,
			})
		}
	}
	return next
}
