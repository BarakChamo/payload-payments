/**
 * @description Behavior tests for reservations in the pure model: a hold's expiry and failure
 * policy, the outcome entry that keeps part, all or none of what it reserved, extending a hold, and
 * reading a state as if expired holds had met their policy.
 */

import { describe, expect, it } from 'vitest'

import { defineBilling } from './catalog.js'
import { balanceStateSchema } from './ledger-schema.js'
import { lotId } from './ledger-types.js'
import { day, entry, packEntry, plain } from './ledger.fixtures.js'
import { project } from './ledger.js'
import {
	extensionEntry,
	holdExpiresAt,
	keptOnFailure,
	outcomeEntry,
	reservationTerms,
	withSettled,
} from './reservations.js'

const pack = packEntry(1, 'pack')
const paid = lotId('pack', 0)

/** @description `minutes` after the first day. */
const at = (minutes: number) => new Date(day(1).getTime() + minutes * 60_000)

/** @description An account with the 120-credit pack and a hold of `quantity` one-credit renders. */
function heldState(quantity: number, extra: Partial<Parameters<typeof entry>[0]> = {}) {
	const hold = entry({
		key: 'hold:a',
		sequence: 2,
		kind: 'usage',
		operation: 'render:1',
		meter: 'render',
		quantity,
		purchasedCredits: quantity,
		draws: [{ lot: paid, credits: quantity }],
		...extra,
	})
	const state = project(plain, [pack, hold])
	const held = state.holds['hold:a']
	if (held === undefined) {
		throw new Error('The fixture holds the reservation.')
	}
	return { state, held }
}

const remaining = (state: ReturnType<typeof project>) =>
	state.lots.find((lot) => lot.id === paid)?.remaining

describe('holdExpiresAt', () => {
	it('should expire a hold at its own expiry, or ten minutes after it was made', () => {
		// Given: a hold with an expiry, and one written before holds carried one
		const timed = heldState(1, { reservedUntil: day(2) }).held
		const legacy = heldState(1).held
		// When / Then: the first expires when it says, the second ten minutes in
		expect([holdExpiresAt(timed), holdExpiresAt(legacy)]).toStrictEqual([
			day(2),
			new Date(day(1).getTime() + 10 * 60_000),
		])
	})
})

describe('keptOnFailure', () => {
	it('should keep nothing, everything, or the quantity the policy names, at most what was held', () => {
		// Given: a hold of four renders
		const { held } = heldState(4)
		// When / Then: each policy keeps its share
		expect([
			keptOnFailure(held, 'release'),
			keptOnFailure(held, 'capture'),
			keptOnFailure(held, { capture: 1 }),
			keptOnFailure(held, { capture: 9 }),
		]).toStrictEqual([0, 4, 1, 4])
	})

	it('should release a hold that names no policy', () => {
		// Given: a hold written before holds carried a policy
		const { held } = heldState(4)
		// When / Then: it keeps nothing
		expect(keptOnFailure(held, held.onFailure)).toBe(0)
	})
})

describe('outcomeEntry', () => {
	it('should return everything a hold drew when it keeps nothing', () => {
		// Given: four renders held from the pack
		const { state, held } = heldState(4)
		// When: the hold ends keeping nothing
		const after = project(plain, [outcomeEntry(plain, held, 0, 3, day(1))], state)
		// Then: the pack is whole again and nothing is held
		expect([remaining(after), after.holds]).toStrictEqual([100, {}])
	})

	it('should keep everything a hold drew when it keeps all of it', () => {
		// Given: four renders held from the pack
		const { state, held } = heldState(4)
		// When: the hold ends keeping all four
		const outcome = outcomeEntry(plain, held, 4, 3, day(1))
		const after = project(plain, [outcome], state)
		// Then: the four credits stay spent and the hold is captured
		expect([outcome.kind, remaining(after), after.holds]).toStrictEqual(['adjustment', 96, {}])
	})

	it('should keep the share of the units it keeps and return the rest', () => {
		// Given: four renders held from the pack
		const { state, held } = heldState(4)
		// When: the hold ends keeping one render
		const after = project(plain, [outcomeEntry(plain, held, 1, 3, day(1))], state)
		// Then: one credit stays spent, three return, and today's usage counts one render
		expect([remaining(after), after.holds, after.daily['2026-11-01']]).toStrictEqual([
			99,
			{},
			{ render: 1 },
		])
	})

	it('should return the units an allowance covered before the credits it charged', () => {
		// Given: a hold of three renders, two covered by the allowance and one paid from the pack
		const { state, held } = heldState(3, {
			period: '2026-11',
			included: 2,
			purchasedCredits: 1,
			draws: [{ lot: paid, credits: 1 }],
		})
		// When: the hold ends keeping two renders
		const after = project(plain, [outcomeEntry(plain, held, 2, 3, day(1))], state)
		// Then: the allowance keeps both renders and the credit returns to the pack
		expect([remaining(after), after.periods['2026-11']?.included]).toStrictEqual([
			100,
			{ render: 2 },
		])
	})
})

describe('extensionEntry', () => {
	it('should move a held reservation’s expiry', () => {
		// Given: a hold that expires on the 2nd
		const { state, held } = heldState(1, { reservedUntil: day(2) })
		// When: it is extended to the 5th
		const after = project(plain, [extensionEntry(held, day(5), 3, day(1))], state)
		// Then: it expires on the 5th and still holds its credit
		const expiries = Object.values(after.holds).map((hold) => holdExpiresAt(hold))
		expect([expiries, remaining(after)]).toStrictEqual([[day(5)], 99])
	})
})

describe('withSettled', () => {
	it('should read expired holds as having met their failure policy, writing nothing', () => {
		// Given: two expired holds of two renders each, one releasing and one capturing on failure
		const release = entry({
			key: 'hold:release',
			sequence: 2,
			kind: 'usage',
			operation: 'render:1',
			meter: 'render',
			quantity: 2,
			purchasedCredits: 2,
			draws: [{ lot: paid, credits: 2 }],
			reservedUntil: day(2),
			onFailure: 'release',
		})
		const capture = { ...release, key: 'hold:capture', sequence: 3, onFailure: 'capture' as const }
		const state = project(plain, [pack, release, capture])
		// When: the state is read after both expired
		const settled = withSettled(plain, state, Object.values(state.holds), day(3))
		// Then: the released credits are back, the captured ones stay spent, and nothing is held
		expect([remaining(settled), settled.holds]).toStrictEqual([98, {}])
	})
})

describe('a stored balance', () => {
	it('should keep a hold’s expiry and failure policy through its stored form', () => {
		// Given: a state holding a reservation that expires on the 2nd and keeps one render on failure
		const { state } = heldState(4, { reservedUntil: day(2), onFailure: { capture: 1 } })
		// When: it is stored as JSON and parsed back, as the balance snapshot is
		// JSON, not structuredClone: the snapshot is stored as JSON text, where dates become strings.
		// oxlint-disable-next-line unicorn/prefer-structured-clone
		const parsed = balanceStateSchema.parse(JSON.parse(JSON.stringify(state)))
		// Then: the hold still expires on the 2nd and keeps one render
		expect(parsed.holds['hold:a']).toMatchObject({ expiresAt: day(2), onFailure: { capture: 1 } })
	})
})

describe('reservationTerms', () => {
	const timed = defineBilling({
		accounts: ['personal'],
		currency: 'usd',
		id: 'timed',
		meters: {
			render: {
				credits: 1,
				label: 'Renders',
				unit: 'video',
				reservation: { ttlMinutes: 20, maxTtlMinutes: 60, onFailure: 'capture' },
			},
			token: { credits: 1, label: 'Tokens', unit: 'token' },
		},
		plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
	})

	it('should take the call’s terms, then the meter’s, then billing’s defaults', () => {
		// Given / When: a render with and without its own terms, and a meter with none
		const own = reservationTerms(
			timed,
			{ meter: 'render', ttlMinutes: 30, onFailure: 'release' },
			day(1),
		)
		const meter = reservationTerms(timed, { meter: 'render' }, day(1))
		const defaults = reservationTerms(timed, { meter: 'token' }, day(1))
		// Then: each expires and fails as the first of those that says
		expect([own, meter, defaults]).toStrictEqual([
			{ ok: true, value: { expiresAt: at(30), onFailure: 'release' } },
			{ ok: true, value: { expiresAt: at(20), onFailure: 'capture' } },
			{ ok: true, value: { expiresAt: at(10), onFailure: 'release' } },
		])
	})

	it('should refuse a reservation longer than its meter allows, or a day by default', () => {
		// Given / When: a render held past its meter's hour, and a token held past a day
		const render = reservationTerms(timed, { meter: 'render', ttlMinutes: 61 }, day(1))
		const token = reservationTerms(timed, { meter: 'token', ttlMinutes: 1441 }, day(1))
		// Then: both are refused, naming the limit
		expect([render, token]).toStrictEqual([
			{
				ok: false,
				error: { code: 'INVALID_RESERVATION', message: 'A reservation lasts at most 60 minutes.' },
			},
			{
				ok: false,
				error: {
					code: 'INVALID_RESERVATION',
					message: 'A reservation lasts at most 1440 minutes.',
				},
			},
		])
	})

	it('should refuse to keep part of a reservation the product priced', () => {
		// Given / When: a priced reservation asked to keep one unit on failure
		const priced = reservationTerms(timed, { onFailure: { capture: 1 } }, day(1))
		// Then: it is refused, as a priced reservation has no units
		expect(priced).toMatchObject({ ok: false, error: { code: 'INVALID_RESERVATION' } })
	})
})
