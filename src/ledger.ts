/**
 * @description The ledger's meaning, independent of storage: how ordered ledger entries fold into
 * an account's balance state of credit lots, period and daily usage, open reservations, debt and
 * disputed payments. Storage replays entries through `applyEntry`; a stored snapshot is only a
 * cache of this fold, so wiping it loses warmth, never data.
 */

import { InvariantError, invariant } from '@tenets/invariant'

import type { BillingCatalog } from './catalog.js'
import { roundCredits } from './credits.js'
import { EMPTY_BALANCE, EXTENSION, OUTCOME, dayOf, lotId } from './ledger-types.js'
import type { BalanceState, Draw, Hold, IssuedLot, LedgerEntry, Lot } from './ledger-types.js'
import { applyDraws } from './lots.js'

/** @description The catalog rules a fold reads. */
export type FoldCatalog = Pick<BillingCatalog, 'integerCredits' | 'creditTypes'>

const KEPT_PERIODS = 3
const KEPT_DAYS = 2

/** @description A record without one key. */
function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
	return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))
}

/** @description The `count` greatest keys of a record keyed by sortable dates. */
function latest<T>(record: Readonly<Record<string, T>>, count: number): Record<string, T> {
	const entries = Object.entries(record).toSorted(([left], [right]) => right.localeCompare(left))
	return Object.fromEntries(entries.slice(0, count))
}

/** @description Adds an entry's lots, settling outstanding debt from them first. */
function issue(
	catalog: FoldCatalog,
	state: BalanceState,
	entry: LedgerEntry,
	issued: readonly IssuedLot[],
): BalanceState {
	let debt = state.debt
	const lots: Lot[] = [...state.lots]
	// Bounded by the lots one entry issues.
	for (const [index, lot] of issued.entries()) {
		const settled = Math.min(debt, lot.credits)
		debt = roundCredits(catalog, debt - settled)
		const base = {
			id: lotId(entry.key, index),
			type: lot.type,
			credits: lot.credits,
			remaining: roundCredits(catalog, lot.credits - settled),
			expired: 0,
			createdAt: entry.createdAt,
		}
		// Absent rather than undefined, so a fold and its stored snapshot compare equal.
		const dated = lot.expiresAt === undefined ? base : { ...base, expiresAt: lot.expiresAt }
		lots.push(entry.payment === undefined ? dated : { ...dated, payment: entry.payment })
	}
	return { ...state, debt, lots }
}

function addUsage(state: BalanceState, entry: LedgerEntry, day: string): BalanceState {
	const periods = { ...state.periods }
	if (entry.period !== undefined) {
		const current = periods[entry.period] ?? { credits: 0, included: {} }
		const included = { ...current.included }
		if (entry.meter !== undefined) {
			included[entry.meter] = (included[entry.meter] ?? 0) + entry.included
		}
		periods[entry.period] = { credits: current.credits + entry.periodCredits, included }
	}
	const daily = { ...state.daily }
	if (entry.meter !== undefined && entry.quantity !== 0) {
		const today = { ...daily[day] }
		today[entry.meter] = (today[entry.meter] ?? 0) + entry.quantity
		daily[day] = today
	}
	return { ...state, periods, daily }
}

function prune(state: BalanceState): BalanceState {
	return {
		...state,
		periods: latest(state.periods, KEPT_PERIODS),
		daily: latest(state.daily, KEPT_DAYS),
	}
}

/** @description The reservation an entry holds: none unless the entry names an operation. */
function holdOf(entry: LedgerEntry, day: string, draws: readonly Draw[]): Hold | undefined {
	if (entry.operation === undefined) {
		return undefined
	}
	const base = {
		key: entry.key,
		operation: entry.operation,
		createdAt: entry.createdAt,
		quantity: entry.quantity,
		included: entry.included,
		periodCredits: entry.periodCredits,
		purchasedCredits: entry.purchasedCredits,
		day,
		credits: entry.periodCredits + entry.purchasedCredits,
		draws,
	}
	const metered = entry.meter === undefined ? base : { ...base, meter: entry.meter }
	const timed =
		entry.reservedUntil === undefined ? metered : { ...metered, expiresAt: entry.reservedUntil }
	const policed = entry.onFailure === undefined ? timed : { ...timed, onFailure: entry.onFailure }
	return entry.period === undefined ? policed : { ...policed, period: entry.period }
}

/**
 * @description Applies a usage or spend entry.
 *
 * @throws { InvariantError } When the entry records no draws and releases no held reservation.
 */
function applySpending(
	catalog: FoldCatalog,
	state: BalanceState,
	entry: LedgerEntry,
): BalanceState {
	const outcomeOf = entry.key.startsWith(OUTCOME) ? entry.key.slice(OUTCOME.length) : undefined
	const hold = outcomeOf === undefined ? undefined : state.holds[outcomeOf]
	// A release carries no draws: it returns exactly what its reservation drew.
	const returned = hold?.draws.map((draw) => ({ lot: draw.lot, credits: -draw.credits }))
	const draws = entry.draws ?? returned
	invariant(
		draws !== undefined,
		`Ledger entry ${entry.key} records no draws and releases no held reservation.`,
	)
	const day = hold?.day ?? dayOf(entry.createdAt)
	const released = outcomeOf === undefined ? { ...state.holds } : without(state.holds, outcomeOf)
	const held = holdOf(entry, day, draws)
	const holds = held === undefined ? released : { ...released, [entry.key]: held }
	const used = addUsage(state, entry, day)
	return { ...used, holds, lots: applyDraws(catalog, state.lots, draws, 'remaining') }
}

/**
 * @description A captured reservation stops being held, and an extended one moves its expiry; neither
 * moves credits.
 */
function capture(state: BalanceState, entry: LedgerEntry): BalanceState {
	if (entry.key.startsWith(OUTCOME)) {
		return { ...state, holds: without(state.holds, entry.key.slice(OUTCOME.length)) }
	}
	const extended = entry.key.startsWith(EXTENSION) ? entry.operation : undefined
	const hold = extended === undefined ? undefined : state.holds[extended]
	return hold === undefined || extended === undefined || entry.reservedUntil === undefined
		? state
		: {
				...state,
				holds: { ...state.holds, [extended]: { ...hold, expiresAt: entry.reservedUntil } },
			}
}

/**
 * @description Credits in (with their lots), a capture (zero credits), or a removal (with its
 * draws).
 *
 * @throws { InvariantError } When credits come in without lots or go out without draws.
 */
function applyCreditChange(
	catalog: FoldCatalog,
	state: BalanceState,
	entry: LedgerEntry,
): BalanceState {
	if (entry.lots !== undefined) {
		return issue(catalog, state, entry, entry.lots)
	}
	if (entry.credits === 0) {
		return capture(state, entry)
	}
	invariant(
		entry.credits < 0 && entry.draws !== undefined,
		`Ledger entry ${entry.key} moves credits without recording its lots or draws.`,
	)
	return { ...state, lots: applyDraws(catalog, state.lots, entry.draws, 'remaining') }
}

function applyDispute(state: BalanceState, entry: LedgerEntry): BalanceState {
	const { payment } = entry
	invariant(payment !== undefined, 'A dispute entry names its payment.')
	const others = state.disputed.filter((reference) => reference !== payment)
	return { ...state, disputed: entry.dispute === 'opened' ? [...others, payment] : others }
}

function applyReview(state: BalanceState, entry: LedgerEntry): BalanceState {
	const { payment } = entry
	invariant(payment !== undefined, 'A review entry names its payment.')
	const others = state.reviewing.filter((reference) => reference !== payment)
	return { ...state, reviewing: entry.review === 'held' ? [...others, payment] : others }
}

/**
 * @description The draws an expiry or reversal recorded.
 *
 * @throws { InvariantError } When the entry recorded none.
 */
function recordedDraws(entry: LedgerEntry): readonly Draw[] {
	invariant(entry.draws !== undefined, `Ledger entry ${entry.key} records no draws.`)
	return entry.draws
}

function applyKind(catalog: FoldCatalog, state: BalanceState, entry: LedgerEntry): BalanceState {
	switch (entry.kind) {
		case 'usage':
		case 'spend': {
			return applySpending(catalog, state, entry)
		}
		case 'purchase':
		case 'adjustment': {
			return applyCreditChange(catalog, state, entry)
		}
		case 'expiry': {
			return { ...state, lots: applyDraws(catalog, state.lots, recordedDraws(entry), 'expired') }
		}
		case 'reversal': {
			return {
				...state,
				debt: roundCredits(catalog, state.debt + entry.debt),
				lots: applyDraws(catalog, state.lots, recordedDraws(entry), 'remaining'),
			}
		}
		case 'dispute': {
			return applyDispute(state, entry)
		}
		case 'review': {
			return applyReview(state, entry)
		}
		default: {
			throw new InvariantError(`Unknown ledger entry kind ${String(entry.kind)}.`)
		}
	}
}

/**
 * @description Folds one entry into the state.
 *
 * @throws { InvariantError } When entries arrive out of sequence: storage must replay in order.
 */
export function applyEntry(
	catalog: FoldCatalog,
	state: BalanceState,
	entry: LedgerEntry,
): BalanceState {
	invariant(
		entry.sequence === state.sequence + 1,
		`Ledger entry ${entry.key} is sequence ${String(entry.sequence)}, expected ${String(state.sequence + 1)}.`,
	)
	const next = applyKind(catalog, state, entry)
	return prune({ ...next, sequence: entry.sequence })
}

/** @description Folds entries, in sequence order, onto a starting state. */
export function project(
	catalog: FoldCatalog,
	entries: readonly LedgerEntry[],
	from: BalanceState = EMPTY_BALANCE,
): BalanceState {
	let state = from
	// Bounded by the entries the caller read.
	for (const entry of entries.toSorted((left, right) => left.sequence - right.sequence)) {
		state = applyEntry(catalog, state, entry)
	}
	return state
}
