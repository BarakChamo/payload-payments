/**
 * @description Behavior tests for expiry write-offs, balances per credit type, disputes and payment
 * reversals over folded lots.
 */

import { describe, expect, it } from 'vitest'

import { balanceStateSchema } from './ledger-schema.js'
import { EMPTY_BALANCE } from './ledger-types.js'
import { catalog, day, entry, packEntry } from './ledger.fixtures.js'
import { applyEntry, project } from './ledger.js'
import { balancesByType, dueExpiries, spendableLots } from './lots.js'
import { reversalOf } from './reversal.js'

describe('dueExpiries', () => {
	it('should write off what is left in an expired lot once per state', () => {
		// Given: a pack whose 20-credit bonus expires on the 31st, 5 of it spent
		const state = project(catalog, [
			packEntry(1, 'pack'),
			entry({
				key: 'spend',
				sequence: 2,
				kind: 'spend',
				credits: 5,
				purchasedCredits: 5,
				draws: [{ lot: 'pack#1', credits: 5 }],
			}),
		])
		// When: expiries are read before and after the 31st
		const due = dueExpiries(state, day(31))
		// Then: nothing is due before, and 15 credits under a key stable for this state after
		expect(dueExpiries(state, day(30))).toStrictEqual([])
		expect(due).toStrictEqual([{ key: 'expire:pack#1:0', lot: 'pack#1', credits: 15 }])
		const expired = applyEntry(
			catalog,
			state,
			entry({
				key: 'expire:pack#1:0',
				sequence: 3,
				kind: 'expiry',
				draws: [{ lot: 'pack#1', credits: 15 }],
			}),
		)
		expect(dueExpiries(expired, day(31))).toStrictEqual([])
		expect(expired.lots[1]).toMatchObject({ remaining: 0, expired: 15 })
	})
})

describe('balancesByType', () => {
	it('should report each type with its next expiry', () => {
		// Given: a pack with a bonus expiring on the 31st
		const state = project(catalog, [packEntry(1, 'pack')])
		// When: balances are read on the 2nd
		const balances = balancesByType(catalog, state, day(2))
		// Then: paid credits never expire and the bonus lists its date
		expect(balances).toStrictEqual([
			{ type: 'paid', label: 'Coins', credits: 100, nextExpiry: null },
			{
				type: 'bonus',
				label: 'Bonus coins',
				credits: 20,
				nextExpiry: { at: day(31), credits: 20 },
			},
		])
	})
})

describe('disputes', () => {
	it('should freeze a disputed payment’s lots until the dispute is won', () => {
		// Given: a paid pack
		const bought = project(catalog, [packEntry(1, 'pack', 'pay_1')])
		// When: a dispute opens, then is won
		const opened = applyEntry(
			catalog,
			bought,
			entry({ key: 'd1', sequence: 2, kind: 'dispute', payment: 'pay_1', dispute: 'opened' }),
		)
		const won = applyEntry(
			catalog,
			opened,
			entry({ key: 'd2', sequence: 3, kind: 'dispute', payment: 'pay_1', dispute: 'won' }),
		)
		// Then: nothing is spendable while disputed and everything is again afterwards
		expect(spendableLots(catalog, opened, day(2))).toStrictEqual([])
		expect(spendableLots(catalog, won, day(2))).toHaveLength(2)
	})
})

describe('reviews', () => {
	it('should freeze a held payment’s lots until its review is released, whatever a dispute does', () => {
		// Given: a paid pack, held for review
		const bought = project(catalog, [packEntry(1, 'pack', 'pay_1')])
		const held = applyEntry(
			catalog,
			bought,
			entry({ key: 'r1', sequence: 2, kind: 'review', payment: 'pay_1', review: 'held' }),
		)
		// When: a dispute opens and is won while it is held, then the review is released
		const disputed = applyEntry(
			catalog,
			applyEntry(
				catalog,
				held,
				entry({ key: 'd1', sequence: 3, kind: 'dispute', payment: 'pay_1', dispute: 'opened' }),
			),
			entry({ key: 'd2', sequence: 4, kind: 'dispute', payment: 'pay_1', dispute: 'won' }),
		)
		const released = applyEntry(
			catalog,
			disputed,
			entry({ key: 'r2', sequence: 5, kind: 'review', payment: 'pay_1', review: 'released' }),
		)
		// Then: the lots stay frozen until the release, and a state without `reviewing` starts empty
		expect(held.reviewing).toStrictEqual(['pay_1'])
		expect(spendableLots(catalog, disputed, day(2))).toStrictEqual([])
		expect(spendableLots(catalog, released, day(2))).toHaveLength(2)
		expect(released.reviewing).toStrictEqual([])
	})
})

describe('stored snapshots', () => {
	it('should read a snapshot stored before reviews existed as holding none', () => {
		// Given: a stored state without `reviewing`
		const { reviewing: _reviewing, ...stored } = EMPTY_BALANCE
		// When: it is parsed
		const parsed = balanceStateSchema.parse(structuredClone(stored))
		// Then: no payment is under review
		expect(parsed.reviewing).toStrictEqual([])
	})
})

describe('reversalOf', () => {
	const now = day(5)

	it('should remove a fully refunded, unspent pack', () => {
		// Given: an unspent pack
		const state = project(catalog, [packEntry(1, 'pack', 'pay_1')])
		// When: the whole payment is refunded
		const reversal = reversalOf(catalog, state, {
			payment: 'pay_1',
			fraction: 1,
			cause: 'refund',
			now,
		})
		// Then: both lots are removed in full and nothing is owed
		expect(reversal).toStrictEqual({
			draws: [
				{ lot: 'pack#0', credits: 100 },
				{ lot: 'pack#1', credits: 20 },
			],
			debt: 0,
			absorbed: 0,
		})
	})

	it('should reverse the same share of each lot for a partial refund, rounding up', () => {
		// Given: an unspent pack
		const state = project(catalog, [packEntry(1, 'pack', 'pay_1')])
		// When: a third of the payment is refunded
		const reversal = reversalOf(catalog, state, {
			payment: 'pay_1',
			fraction: 1 / 3,
			cause: 'refund',
			now,
		})
		// Then: each lot loses a third of its original credits, rounded up to six places
		expect(reversal.draws).toStrictEqual([
			{ lot: 'pack#0', credits: 33.333334 },
			{ lot: 'pack#1', credits: 6.666667 },
		])
	})

	it('should absorb spent credits on a refund', () => {
		// Given: a pack with 110 credits spent
		const state = project(catalog, [
			packEntry(1, 'pack', 'pay_1'),
			entry({
				key: 'spend',
				sequence: 2,
				kind: 'spend',
				draws: [
					{ lot: 'pack#1', credits: 20 },
					{ lot: 'pack#0', credits: 90 },
				],
			}),
		])
		// When: the whole payment is refunded
		const reversal = reversalOf(catalog, state, {
			payment: 'pay_1',
			fraction: 1,
			cause: 'refund',
			now,
		})
		// Then: the 10 unspent credits are removed and the 110 spent are written off
		expect(reversal).toStrictEqual({
			draws: [{ lot: 'pack#0', credits: 10 }],
			debt: 0,
			absorbed: 110,
		})
	})

	it('should take spent credits from other lots, then record debt, on a chargeback', () => {
		// Given: a pack with 110 credits spent and 50 credits in another, granted lot
		const state = project(catalog, [
			packEntry(1, 'pack', 'pay_1'),
			entry({
				key: 'spend',
				sequence: 2,
				kind: 'spend',
				draws: [
					{ lot: 'pack#1', credits: 20 },
					{ lot: 'pack#0', credits: 90 },
				],
			}),
			entry({
				key: 'gift',
				sequence: 3,
				kind: 'adjustment',
				credits: 50,
				lots: [{ type: 'paid', credits: 50 }],
			}),
		])
		// When: the payment is charged back
		const reversal = reversalOf(catalog, state, {
			payment: 'pay_1',
			fraction: 1,
			cause: 'chargeback',
			now,
		})
		// Then: 10 come from the pack, 50 from the gift, and 60 become debt
		expect(reversal).toStrictEqual({
			draws: [
				{ lot: 'pack#0', credits: 10 },
				{ lot: 'gift#0', credits: 50 },
			],
			debt: 60,
			absorbed: 0,
		})
	})

	it('should not count expired credits as owed', () => {
		// Given: a pack whose 20 bonus credits expired unspent
		const state = project(catalog, [
			packEntry(1, 'pack', 'pay_1'),
			entry({
				key: 'expire',
				sequence: 2,
				kind: 'expiry',
				draws: [{ lot: 'pack#1', credits: 20 }],
			}),
		])
		// When: the payment is charged back
		const reversal = reversalOf(catalog, state, {
			payment: 'pay_1',
			fraction: 1,
			cause: 'chargeback',
			now: day(31),
		})
		// Then: the paid credits are removed and no debt is recorded for the expired bonus
		expect(reversal).toStrictEqual({
			draws: [{ lot: 'pack#0', credits: 100 }],
			debt: 0,
			absorbed: 0,
		})
	})

	it('should reject a fraction outside (0, 1]', () => {
		// Given: any state
		// When: a reversal of nothing is requested
		// Then: it is a programmer error
		expect(() =>
			reversalOf(catalog, EMPTY_BALANCE, { payment: 'x', fraction: 0, cause: 'refund', now }),
		).toThrow('A reversal reverses part of a payment.')
	})
})
