/**
 * @description Proves typed credits end to end against a real in-memory Payload: lots with their
 * own expiry spent in priority order, product-priced debits, concurrent spends, expiry write-offs,
 * staff adjustments, and the balance snapshot matching a full fold of the ledger.
 */

import type { PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { EMPTY_BALANCE, project } from '../index.js'
import { balanceOf } from './balance.js'
import { accountOf, bootCredits, catalog } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { stateOf } from './entries.js'
import { debit } from './ledger.js'
import { relationIdFor } from './ports.js'
import { captureReservation } from './reservations.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { payload3OnMongo } from './test-db.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

describe('typed credits', () => {
	it('should issue a pack as paid and bonus lots and spend the bonus first', async () => {
		// Given: a person who bought a pack of 100 paid and 20 bonus coins
		const buyer = await harness.person('ada')
		await harness.recordPack(buyer.account)
		// When: an episode priced at 30 coins is bought
		const bought = await harness.spend(buyer.userId, 30, 'episode:9')
		// Then: the bonus is spent first, then 10 paid coins, and the bonus expiry is reported
		expect(bought.status).toBe(200)
		const account = await buyer.current()
		expect(account.balances.map((entry) => [entry.type, entry.credits])).toStrictEqual([
			['paid', 90],
			['bonus', 0],
		])
		expect(account.purchased).toBe(90)
	})

	it('should answer 402 with what was needed and available, and replay a key once', async () => {
		// Given: a person with a 120-coin pack
		const buyer = await harness.person('grace')
		await harness.recordPack(buyer.account)
		// When: a 500-coin item is attempted, then a 50-coin item twice, then the key reused at 60
		const short = await harness.spend(buyer.userId, 500, 'item:big')
		const first = await harness.spend(buyer.userId, 50, 'item:small')
		const again = await harness.spend(buyer.userId, 50, 'item:small')
		const conflict = await harness.spend(buyer.userId, 60, 'item:small')
		// Then: the short debit reports its numbers, the repeat replays and the reuse conflicts
		expect(short.status).toBe(402)
		expect(short.body['error']).toMatchObject({
			code: 'INSUFFICIENT_CREDITS',
			required: 500,
			available: 120,
		})
		expect([first.status, again.body['replayed'], conflict.status]).toStrictEqual([200, true, 409])
		const account = await buyer.current()
		expect(account.purchased).toBe(70)
	})

	it('should round a fractional product price up to whole credits', async () => {
		// Given: a whole-credit catalog and a person with a pack
		const buyer = await harness.person('kurt')
		await harness.recordPack(buyer.account)
		// When: an item priced at 2.2 credits is bought
		const bought = await harness.spend(buyer.userId, 2.2, 'item:fraction')
		// Then: three credits are charged
		expect(bought.body['allocation']).toMatchObject({ purchasedCredits: 3 })
	})

	it('should never overspend under concurrent debits', async () => {
		// Given: a person with 120 coins
		const buyer = await harness.person('edsger')
		await harness.recordPack(buyer.account)
		// When: six 30-coin items are bought at once
		const keys = ['race:1', 'race:2', 'race:3', 'race:4', 'race:5', 'race:6']
		const results = await Promise.all(keys.map(async (key) => harness.spend(buyer.userId, 30, key)))
		// Then: exactly four succeed and the account ends at zero
		const statuses = results.map((result) => result.status)
		expect(statuses.filter((status) => status === 200)).toHaveLength(4)
		expect(statuses.filter((status) => status === 402)).toHaveLength(2)
		const account = await buyer.current()
		expect(account.purchased).toBe(0)
	})
})

describe('expiry', () => {
	it('should write off an expired lot once however often the balance is read', async () => {
		// Given: a pack whose 20-coin bonus expires after 30 days, 5 of it spent
		const buyer = await harness.person('barbara')
		await harness.recordPack(buyer.account)
		await harness.spend(buyer.userId, 5, 'expiry:spend')
		// When: the balance is read twice after the bonus expired
		const later = new Date(Date.now() + 31 * 86_400_000)
		await balanceOf(harness.payload, catalog, buyer.account, later)
		const balance = await balanceOf(harness.payload, catalog, buyer.account, later)
		// Then: one expiry row removes the 15 left and the paid coins remain
		const expiries = await harness.expiriesOf(buyer.account)
		expect(expiries).toStrictEqual([['1', 15]])
		expect(balance.purchased).toBe(100)
		expect(balance.history[0]).toMatchObject({ label: 'Credits expired', credits: -15 })
	})
})

describe('staff adjustments', () => {
	/** @description Creates ledger rows for the account as the staff user, through access control. */
	async function staffAdjuster(account: string) {
		const user = await harness.staffUser()
		return async (data: Record<string, unknown>) =>
			harness.payload.create({
				collection: DEFAULT_SLUGS.ledger,
				data: { account: relationIdFor(harness.payload, 'accounts', account), ...data },
				overrideAccess: false,
				user,
			})
	}

	// Payload 3 on MongoDB: a known adapter issue with this sequence; see TESTING.md.
	it.skipIf(payload3OnMongo())(
		'should issue a typed lot and refuse removing more than the account holds',
		async () => {
			// Given: a person and a staff user
			const buyer = await harness.person('fran')
			const adjust = await staffAdjuster(buyer.account)
			// When: staff add 10 bonus coins with a reason, then try to remove 50
			await adjust({ credits: 10, creditType: 'bonus', reason: 'daily' })
			const removal = adjust({ credits: -50 })
			// Then: the bonus lot expires in 30 days and the removal is refused
			await expect(removal).rejects.toThrow('The account holds 10 spendable credits.')
			const account = await buyer.current()
			const bonus = account.balances.find((entry) => entry.type === 'bonus')
			expect(bonus?.nextExpiry?.credits).toBe(10)
			const balance = await balanceOf(harness.payload, catalog, buyer.account)
			expect(balance.history[0]?.label).toBe('Daily reward')
		},
	)

	it.skipIf(payload3OnMongo())(
		'should remove only the credits staff entered when a removal carries lots',
		async () => {
			// Given: a person with 120 coins
			const buyer = await harness.person('ida')
			await harness.recordPack(buyer.account)
			const adjust = await staffAdjuster(buyer.account)
			// When: staff remove one coin in a request that also carries a million-coin lot and a payment
			await adjust({
				credits: -1,
				lots: [{ type: 'paid', credits: 1_000_000 }],
				payment: 'forged',
				debt: 5,
				offer: 'day',
			})
			// Then: the account lost one coin and the stored row carries none of the extra fields
			const balance = await balanceOf(harness.payload, catalog, buyer.account)
			expect([balance.purchased, balance.access.features['vip']]).toStrictEqual([119, false])
			const [row] = (await harness.rowsOf(buyer.account)).filter((entry) => entry.credits === -1)
			expect(row).toMatchObject({ kind: 'adjustment', debt: 0 })
			expect([row?.lots, row?.payment, row?.offer]).toStrictEqual([undefined, undefined, undefined])
		},
	)

	it.skipIf(payload3OnMongo())(
		'should issue only the lot staff entered when an addition carries draws',
		async () => {
			// Given: a person with 120 coins
			const buyer = await harness.person('joan')
			await harness.recordPack(buyer.account)
			const adjust = await staffAdjuster(buyer.account)
			// When: staff add 5 coins in a request that also draws 100 coins and sets its own sequence
			await adjust({
				credits: 5,
				draws: [{ lot: 'forged#0', credits: 100 }],
				sequence: 999,
				periodCredits: 40,
			})
			// Then: the account gained 5 coins at its next position, with one 5-coin paid lot
			const balance = await balanceOf(harness.payload, catalog, buyer.account)
			expect(balance.purchased).toBe(125)
			const rows = await harness.rowsOf(buyer.account)
			const added = rows.find((entry) => entry.credits === 5)
			expect(added?.sequence).toBe(rows.length)
			expect([added?.lots, added?.draws, added?.periodCredits]).toStrictEqual([
				[{ type: 'paid', credits: 5 }],
				undefined,
				0,
			])
		},
	)
})

describe('a host request billing wrote with', () => {
	it.skipIf(payload3OnMongo())(
		'should still run the staff checks on a later adjustment in the same request',
		async () => {
			// Given: a person with 120 coins and a 3-render reservation
			const buyer = await harness.person('kay')
			await harness.recordPack(buyer.account)
			const reserved = await debit(harness.payload, catalog, {
				account: accountOf(buyer.account),
				key: 'render-kay',
				meter: 'render',
				quantity: 3,
				reserve: true,
				overageBilling: false,
			})
			const reservation = reserved.ok ? reserved.value.reservation : undefined
			if (reservation === undefined) {
				throw new Error('A reserved debit names its reservation.')
			}
			// And: a staff member's request that captures the reservation
			const user = await harness.staffUser()
			const req = { payload: harness.payload, context: {}, user } as PayloadRequest
			await captureReservation(req, 'render-kay', reservation)
			// When: the same request adds a 5-coin adjustment through access control
			await harness.payload.create({
				collection: DEFAULT_SLUGS.ledger,
				data: { account: relationIdFor(harness.payload, 'accounts', buyer.account), credits: 5 },
				overrideAccess: false,
				user,
				req,
			})
			// Then: the staff hook issued its lot at the account's next position
			const balance = await balanceOf(harness.payload, catalog, buyer.account)
			expect(balance.purchased).toBe(122)
			const rows = await harness.rowsOf(buyer.account)
			expect(rows.at(-1)).toMatchObject({
				credits: 5,
				sequence: rows.length,
				lots: [{ credits: 5 }],
			})
		},
	)
})

describe('ledger rows', () => {
	it('should refuse a row without its sequence and revision', async () => {
		// Given: a person's account
		const buyer = await harness.person('lin')
		// When: a row is written past the staff hook without claiming a position
		const written = harness.payload.create({
			collection: DEFAULT_SLUGS.ledger,
			data: {
				account: relationIdFor(harness.payload, 'accounts', buyer.account),
				key: 'unpositioned',
				credits: 0,
			},
			context: { billingRuntime: true },
			overrideAccess: true,
		})
		// Then: the ledger refuses it, naming both fields
		await expect(written).rejects.toThrow(/Sequence.*Revision|Revision.*Sequence/)
		expect(await harness.rowsOf(buyer.account)).toStrictEqual([])
	})
})

describe('balance snapshot', () => {
	it('should match a full fold of the ledger and rebuild identically when deleted', async () => {
		// Given: an account with more rows than the snapshot lets a read fold
		const buyer = await harness.person('codd')
		await harness.recordPack(buyer.account, 'chest')
		await harness.spendMany(buyer.userId, 30)
		// When: the state is read, which saves a snapshot
		const cached = await stateOf(harness.payload, catalog, buyer.account)
		const where = { account: { equals: buyer.account } }
		const snapshots = await harness.payload.count({
			collection: DEFAULT_SLUGS.balances,
			overrideAccess: true,
			where,
		})
		// Then: it equals folding every row, and deleting the snapshot rebuilds the same state
		expect(snapshots.totalDocs).toBe(1)
		const rows = await harness.rowsOf(buyer.account)
		expect(cached).toStrictEqual(project(catalog, rows, EMPTY_BALANCE))
		await harness.payload.delete({
			collection: DEFAULT_SLUGS.balances,
			where,
			overrideAccess: true,
		})
		await expect(stateOf(harness.payload, catalog, buyer.account)).resolves.toStrictEqual(cached)
		expect(cached.lots[0]?.remaining).toBe(470)
	})
})
