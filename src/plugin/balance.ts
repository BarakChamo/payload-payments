import type { Payload, PayloadRequest } from 'payload'

/**
 * @description Account credit and quota balances from the plan and the folded ledger. Reading a
 * balance also settles what time has decided: reservations abandoned for ten minutes are returned
 * and lots past their expiry are written off, each once under a unique key.
 */
import {
	CREDITS,
	balancesByType,
	currentPeriod,
	dayOf,
	dueExpiries,
	holdExpired,
	roundCredits,
	spendableLots,
	withSettled,
} from '../index.js'
import type { BalanceState, BillingCatalog, Lot, Period } from '../index.js'
import { accountEntitlements } from './access-grants.js'
import { inOrder, insertAt, ledgerRow, stateOf } from './entries.js'
import type { LedgerRow } from './entries.js'
import { slugsOf } from './ports.js'
import { expireHold } from './reservations.js'
import { planOf } from './subscription.js'
import type { PlanState } from './subscription.js'

/** @description What an account has left this period, in its lots, and what it owes. */
export interface Balance {
	readonly access: Awaited<ReturnType<typeof accountEntitlements>>
	readonly heldCredits: number
	readonly daily: Record<string, number>
	readonly history: readonly { id: string; date: string; label: string; credits: number }[]
	/** @description The account's last sequence; a write takes the next one. */
	readonly revision: number
	readonly state: BalanceState
	readonly plan: PlanState
	readonly period: Period
	/**
	 * @description Period credits left, and units left of each meter's allowance. `meters` holds only
	 * the meters the plan includes units of.
	 */
	readonly remaining: {
		readonly credits: number
		readonly meters: Readonly<Record<string, number>>
	}
	/** @description Credits in spendable lots, all types together. */
	readonly purchased: number
	/** @description Spendable lots in spend order. */
	readonly lots: readonly Lot[]
	readonly balances: ReturnType<typeof balancesByType>
	readonly debt: number
	/** @description What the period has used, as the allocation waterfall reads it. */
	readonly used: { readonly credits: number; readonly included: Readonly<Record<string, number>> }
}

const HISTORY = 5

type HistoryLabel = (catalog: BillingCatalog, row: LedgerRow, state: BalanceState) => string

/** @description How each kind of row reads in the account's recent activity. */
const HISTORY_LABELS: Readonly<Record<LedgerRow['kind'], HistoryLabel>> = {
	usage: (catalog, row, state) => {
		if (row.quantity < 0) {
			return 'Reservation returned'
		}
		return row.operation !== undefined && state.holds[row.key] !== undefined
			? 'Reserved'
			: (catalog.meters[row.meter ?? '']?.label ?? 'Usage')
	},
	spend: (catalog, row) => row.label ?? catalog.offers[row.offer ?? '']?.label ?? 'Purchase',
	purchase: (_catalog, row) => row.label ?? 'Credit pack',
	adjustment: (catalog, row) => catalog.reasons[row.reason ?? 'adjustment'] ?? 'Adjustment',
	expiry: () => 'Credits expired',
	reversal: (_catalog, row) => (row.reason === 'chargeback' ? 'Chargeback' : 'Refund'),
	dispute: (_catalog, row) => (row.dispute === 'opened' ? 'Payment disputed' : 'Dispute closed'),
	review: (_catalog, row) => (row.review === 'held' ? 'Payment under review' : 'Review closed'),
}

const drawn = (row: LedgerRow) => (row.draws ?? []).reduce((sum, draw) => sum + draw.credits, 0)
const spent = (row: LedgerRow) => -(row.periodCredits + row.purchasedCredits)
const issued = (row: LedgerRow) => row.credits

/** @description How many credits each kind of row moved, as the account's activity shows it. */
const HISTORY_CREDITS: Readonly<Record<LedgerRow['kind'], (row: LedgerRow) => number>> = {
	usage: spent,
	spend: spent,
	purchase: issued,
	adjustment: issued,
	expiry: (row) => -drawn(row),
	reversal: (row) => -drawn(row),
	dispute: () => 0,
	review: () => 0,
}

/**
 * @description Whether a row is activity the account sees, rather than bookkeeping: a capture keeps
 * what its reservation already took, so only the unused part it returns counts.
 */
export const isActivity = (row: LedgerRow) => !row.key.startsWith('outcome:') || row.quantity < 0

/** @description How a row reads in the account's activity: its label and the credits it moved. */
export const activityOf = (catalog: BillingCatalog, row: LedgerRow, state: BalanceState) => ({
	label: HISTORY_LABELS[row.kind](catalog, row, state),
	credits: roundCredits(catalog, HISTORY_CREDITS[row.kind](row)),
})

/** @description The account's latest activity, newest first; captures are bookkeeping, not activity. */
async function recentActivity(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	state: BalanceState,
	req?: PayloadRequest,
) {
	const found = await payload.find({
		...(req === undefined ? {} : { req }),
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: HISTORY * 2,
		overrideAccess: true,
		sort: '-sequence',
		where: { account: { equals: accountId } },
	})
	return found.docs
		.map((document) => ledgerRow.parse(document))
		.filter((row) => isActivity(row))
		.slice(0, HISTORY)
		.map((row) => {
			const { label, credits } = activityOf(catalog, row, state)
			return { id: row.key, date: row.createdAt.toISOString(), label, credits }
		})
}

/**
 * @description Returns abandoned reservations and writes off expired lots, each under a unique key so
 * concurrent readers write it once. Returns whether anything was written.
 */
async function settle(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	initial: BalanceState,
	now: Date,
): Promise<boolean> {
	const abandoned = Object.values(initial.holds).filter((hold) => holdExpired(hold, now))
	// Bounded by the account's open reservations.
	for (const hold of abandoned) {
		await expireHold(payload, catalog, hold)
	}
	// A returned reservation may refill an expired lot, so expiry reads the state after returns.
	const state = abandoned.length > 0 ? await stateOf(payload, catalog, accountId) : initial
	const due = dueExpiries(state, now)
	// One write-off per expired lot; a lost sequence race leaves the rest for the next read.
	let sequence = state.sequence
	for (const expiry of due) {
		sequence += 1
		const written = await insertAt(payload, {
			accountId,
			sequence,
			data: {
				key: expiry.key,
				kind: 'expiry',
				draws: [{ lot: expiry.lot, credits: expiry.credits }],
				note: 'Credits expired',
			},
		})
		if (written === 'conflict') {
			break
		}
	}
	return abandoned.length > 0 || due.length > 0
}

/** @description The account's balance now. */
export async function balanceOf(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	now: Date = new Date(),
	recover = true,
	req?: PayloadRequest,
): Promise<Balance> {
	const [plan, initial] = await inOrder(req, [
		async () => planOf(payload, catalog, accountId, now, req),
		async () => stateOf(payload, catalog, accountId, req),
	])
	const settledState =
		recover && (await settle(payload, catalog, accountId, initial, now))
			? await stateOf(payload, catalog, accountId)
			: initial
	// A read that does not settle still counts lapsed reservations as failed under their policy.
	const abandoned = Object.values(settledState.holds).filter((hold) => holdExpired(hold, now))
	const state = withSettled(catalog, settledState, abandoned, now)
	const period = currentPeriod(now, plan.subscription)
	const used = state.periods[period.key] ?? { credits: 0, included: {} }
	const grants = catalog.plans[plan.plan]?.grants ?? {}
	const meters = Object.fromEntries(
		Object.keys(catalog.meters).flatMap((meter) => {
			const granted = grants[meter]
			return granted === undefined
				? []
				: [[meter, Math.max(0, granted - (used.included[meter] ?? 0))]]
		}),
	)
	const lots = spendableLots(catalog, state, now)
	const live = Object.values(state.holds)
	const [access, history] = await inOrder(req, [
		async () => accountEntitlements(payload, catalog, accountId, plan.plan, now, req),
		async () => recentActivity(payload, catalog, accountId, state, req),
	])
	return {
		access,
		heldCredits: roundCredits(
			catalog,
			live.reduce((sum, hold) => sum + hold.credits, 0),
		),
		daily: { ...state.daily[dayOf(now)] },
		history,
		revision: settledState.sequence,
		state,
		period,
		plan,
		purchased: roundCredits(
			catalog,
			lots.reduce((sum, lot) => sum + lot.remaining, 0),
		),
		lots,
		balances: balancesByType(catalog, state, now),
		debt: state.debt,
		remaining: {
			credits: Math.max(
				0,
				roundCredits(catalog, (plan.confirmedCredits ?? grants[CREDITS] ?? 0) - used.credits),
			),
			meters,
		},
		used: { credits: used.credits, included: { ...used.included } },
	}
}
