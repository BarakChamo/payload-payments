/** @description Behavior tests for how ledger entries fold into lots, usage and holds, in order. */

import { describe, expect, it } from 'vitest'

import { EMPTY_BALANCE } from './ledger-types.js'
import type { LedgerEntry } from './ledger-types.js'
import { catalog, day, entry, packEntry, plain } from './ledger.fixtures.js'
import { applyEntry, project } from './ledger.js'
import { spendableLots } from './lots.js'

describe('spendableLots', () => {
	// @lat: [[tests#Ledger fold#Lot spend order]]
	it('should spend bonus before paid credits, then the soonest-expiring lot', () => {
		// Given: a pack (paid + bonus expiring on the 31st) and an older bonus expiring on the 10th
		const state = project(catalog, [
			entry({
				key: 'grant',
				sequence: 1,
				kind: 'adjustment',
				credits: 5,
				lots: [{ type: 'bonus', credits: 5, expiresAt: day(10) }],
			}),
			packEntry(2, 'pack'),
		])
		// When: the spend order is read on the 2nd
		const order = spendableLots(catalog, state, day(2)).map((lot) => lot.id)
		// Then: bonus lots come first, soonest expiry first, and paid credits last
		expect(order).toStrictEqual(['grant#0', 'pack#1', 'pack#0'])
	})

	it('should never offer an expired lot', () => {
		// Given: a pack whose bonus lot expires on the 31st
		const state = project(catalog, [packEntry(1, 'pack')])
		// When: the spend order is read after expiry
		const order = spendableLots(catalog, state, day(31)).map((lot) => lot.id)
		// Then: only the paid lot remains spendable
		expect(order).toStrictEqual(['pack#0'])
	})
})

describe('applyEntry', () => {
	it('should refuse credits in without lots, and a spend without draws', () => {
		// Given: a purchase with no lots and a usage with no draws that releases nothing
		const bare = entry({ key: 'bare', sequence: 1, kind: 'purchase', credits: 10 })
		const spend = entry({ key: 'use', sequence: 1, kind: 'usage', purchasedCredits: 3 })
		// When / Then: each is a programmer error naming the entry
		expect(() => project(plain, [bare])).toThrow(
			'Ledger entry bare moves credits without recording its lots or draws.',
		)
		expect(() => project(plain, [spend])).toThrow(
			'Ledger entry use records no draws and releases no held reservation.',
		)
	})

	it('should refuse an expiry or reversal without draws', () => {
		// Given: an expiry and a reversal that recorded no draws
		const expiry = entry({ key: 'expire:1', sequence: 1, kind: 'expiry' })
		const reversal = entry({ key: 'reverse:1', sequence: 1, kind: 'reversal' })
		// When / Then: each is a programmer error naming the entry
		expect(() => project(plain, [expiry])).toThrow('Ledger entry expire:1 records no draws.')
		expect(() => project(plain, [reversal])).toThrow('Ledger entry reverse:1 records no draws.')
	})

	it('should apply a debit to the lots it drew from', () => {
		// Given: a pack
		const bought = project(catalog, [packEntry(1, 'pack')])
		// When: a spend draws all the bonus and five paid credits
		const spent = applyEntry(
			catalog,
			bought,
			entry({
				key: 'unlock',
				sequence: 2,
				kind: 'spend',
				credits: 25,
				purchasedCredits: 25,
				draws: [
					{ lot: 'pack#1', credits: 20 },
					{ lot: 'pack#0', credits: 5 },
				],
			}),
		)
		// Then: the bonus lot is empty and the paid lot has 95 left
		expect(spent.lots.map((lot) => [lot.id, lot.remaining])).toStrictEqual([
			['pack#0', 95],
			['pack#1', 0],
		])
	})

	// @lat: [[tests#Ledger fold#Out-of-sequence rows refused]]
	it('should reject an entry out of sequence', () => {
		// Given: an empty account
		// When: its first applied entry claims sequence 2
		// Then: the fold refuses, because storage must replay in order
		expect(() =>
			applyEntry(catalog, EMPTY_BALANCE, entry({ key: 'late', sequence: 2, kind: 'purchase' })),
		).toThrow('Ledger entry late is sequence 2, expected 1.')
	})

	// @lat: [[tests#Ledger fold#Debt repaid first]]
	it('should settle outstanding debt from new credits first', () => {
		// Given: an account owing 30 credits after a chargeback
		const owing = project(catalog, [
			entry({ key: 'chargeback', sequence: 1, kind: 'reversal', debt: 30, draws: [] }),
		])
		// When: a pack issues 100 paid and 20 bonus credits
		const settled = applyEntry(catalog, owing, packEntry(2, 'pack'))
		// Then: the debt is repaid from the first lot and none remains
		expect(settled.debt).toBe(0)
		expect(settled.lots.map((lot) => lot.remaining)).toStrictEqual([70, 20])
	})

	it('should keep only the latest periods and today and yesterday of daily usage', () => {
		// Given: renders on four days across four periods
		const entries = [1, 2, 3, 4].map((n) =>
			entry({
				key: `render-${String(n)}`,
				sequence: n,
				kind: 'usage',
				meter: 'render',
				quantity: 1,
				included: 1,
				period: `2026-0${String(n)}`,
				createdAt: day(n),
				draws: [],
			}),
		)
		// When: the ledger is folded
		const state = project(catalog, entries)
		// Then: three periods and two days are retained
		expect(Object.keys(state.periods).toSorted()).toStrictEqual(['2026-02', '2026-03', '2026-04'])
		expect(Object.keys(state.daily).toSorted()).toStrictEqual(['2026-11-03', '2026-11-04'])
	})
})

describe('reservations', () => {
	const purchase = entry({
		key: 'stripe:a',
		sequence: 1,
		kind: 'purchase',
		credits: 10,
		lots: [{ type: 'credits', credits: 10 }],
	})
	const hold = entry({
		key: 'hold:1',
		sequence: 2,
		kind: 'usage',
		operation: 'render-1',
		meter: 'render',
		quantity: 4,
		purchasedCredits: 4,
		createdAt: day(1),
		draws: [{ lot: 'stripe:a#0', credits: 4 }],
	})

	// @lat: [[tests#Ledger fold#Release returns credits to their lots]]
	it('should return a released reservation to the lots it drew from and stop holding it', () => {
		// Given: a reservation of 4 purchased credits
		const held = project(plain, [purchase, hold])
		expect(Object.keys(held.holds)).toStrictEqual(['hold:1'])
		// When: its release, written without draws, is applied the next day
		const released = applyEntry(
			plain,
			held,
			entry({
				key: 'outcome:hold:1',
				sequence: 3,
				kind: 'usage',
				meter: 'render',
				quantity: -4,
				purchasedCredits: -4,
				createdAt: day(2),
			}),
		)
		// Then: the lot is whole again, nothing is held, and the day of the reservation is restored
		expect(released.lots[0]?.remaining).toBe(10)
		expect(released.holds).toStrictEqual({})
		expect(released.daily['2026-11-01']).toStrictEqual({ render: 0 })
	})

	it('should stop holding a captured reservation without moving credits', () => {
		// Given: a reservation of 4 purchased credits
		const held = project(plain, [purchase, hold])
		// When: it is captured
		const captured = applyEntry(
			plain,
			held,
			entry({ key: 'outcome:hold:1', sequence: 3, kind: 'adjustment', credits: 0 }),
		)
		// Then: the credits stay spent and the hold is gone
		expect(captured.lots[0]?.remaining).toBe(6)
		expect(captured.holds).toStrictEqual({})
	})
})

describe('project', () => {
	it('should reach the same state from any snapshot plus the entries after it', () => {
		// Given: a ledger with purchases, spends, a hold, a release, an expiry and a chargeback
		const entries: LedgerEntry[] = [
			packEntry(1, 'pack', 'pay_1'),
			entry({
				key: 'use',
				sequence: 2,
				kind: 'usage',
				meter: 'render',
				quantity: 3,
				purchasedCredits: 3,
				period: 'p',
				draws: [{ lot: 'pack#1', credits: 3 }],
			}),
			entry({
				key: 'hold:1',
				sequence: 3,
				kind: 'usage',
				operation: 'op',
				meter: 'render',
				quantity: 2,
				purchasedCredits: 2,
				period: 'p',
				draws: [{ lot: 'pack#1', credits: 2 }],
			}),
			entry({
				key: 'outcome:hold:1',
				sequence: 4,
				kind: 'usage',
				meter: 'render',
				quantity: -2,
				purchasedCredits: -2,
				period: 'p',
				draws: [{ lot: 'pack#1', credits: -2 }],
			}),
			entry({
				key: 'expire:pack#1:0',
				sequence: 5,
				kind: 'expiry',
				createdAt: day(31),
				draws: [{ lot: 'pack#1', credits: 17 }],
			}),
			entry({
				key: 'cb',
				sequence: 6,
				kind: 'reversal',
				payment: 'pay_1',
				debt: 3,
				draws: [{ lot: 'pack#0', credits: 100 }],
			}),
			packEntry(7, 'pack-2', 'pay_2'),
		]
		const full = project(catalog, entries)
		// When: the fold restarts from every intermediate snapshot
		// Then: each reaches the same final state
		for (let split = 0; split <= entries.length; split += 1) {
			const snapshot = project(catalog, entries.slice(0, split))
			expect(project(catalog, entries.slice(split), snapshot)).toStrictEqual(full)
		}
		expect(full.debt).toBe(0)
		expect(full.lots.find((lot) => lot.id === 'pack-2#0')?.remaining).toBe(97)
	})
})
