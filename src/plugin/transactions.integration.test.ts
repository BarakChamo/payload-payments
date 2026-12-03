/**
 * @description Proves on the transactional databases (`TEST_DB=postgres` or `mongodb`; skipped on
 * SQLite) that an offer
 * purchase writes its credit debit and its access grant in one transaction, and that concurrent
 * spends serialize on the account's sequence without overspending. The file boots one database:
 * `getPayload` caches its instance, so a second boot in the same file would reuse a destroyed one.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { defineBilling } from '../index.js'
import { membershipsOf } from './accounts.js'
import { balanceOf } from './balance.js'
import { closeTestPayload, testPayload } from './credits-test-support.js'
import { debit } from './ledger.js'
import { purchaseOffer } from './offers.js'
import { testDB } from './test-db.js'
import { issueCredits } from './purchases.js'

const catalog = defineBilling({
	accounts: ['personal'],
	id: 'pg',
	currency: 'usd',
	integerCredits: true,
	offers: { day: { label: 'Day pass', plan: 'vip', durationDays: 1, credits: 50 } },
	features: { vip: 'Everything' },
	meters: {},
	plans: {
		free: { label: 'Free', grants: { credits: 0 }, limits: {} },
		vip: { label: 'VIP', enrollment: 'invite', features: ['vip'], grants: {}, limits: {} },
	},
})

let payload: Payload
const transactional = testDB() !== 'sqlite'

beforeAll(async () => {
	if (transactional) {
		payload = await testPayload(catalog)
	}
}, 180_000)

afterAll(async () => {
	if (transactional) {
		await closeTestPayload(payload)
	}
})

async function fundedAccount(name: string, credits: number) {
	const user = await payload.create({
		collection: 'users',
		data: { name, email: `${name}@example.com` },
		overrideAccess: true,
	})
	const [account] = await membershipsOf(payload, catalog, { id: String(user.id), name })
	if (account === undefined) {
		throw new Error('A new user has a personal account.')
	}
	await issueCredits(payload, catalog, {
		accountId: account.id,
		key: `fund:${name}`,
		grants: { credits },
		kind: 'adjustment',
		reason: 'adjustment',
	})
	return account
}

/** @description Makes access-grant writes fail until the returned spy is restored. */
function failGrantWrites() {
	const create = payload.create.bind(payload)
	return vi.spyOn(payload, 'create').mockImplementation(async (options) => {
		if (options.collection === 'billing-access-grants') {
			throw new Error('grant storage unavailable')
		}
		return create(options)
	})
}

/** @description Five concurrent 30-credit spends against one account. */
async function raceSpends(account: Awaited<ReturnType<typeof fundedAccount>>) {
	return Promise.all(
		[1, 2, 3, 4, 5].map(async (n) =>
			debit(payload, catalog, {
				account,
				key: `race:${String(n)}`,
				credits: 30,
				label: 'Item',
				overageBilling: false,
			}),
		),
	)
}

describe.skipIf(!transactional)('offers in a transaction', () => {
	it('should leave neither the debit nor the grant when the grant write fails', async () => {
		// Given: an account with 120 credits and a grant write that fails
		const account = await fundedAccount('atomic', 120)
		const spy = failGrantWrites()
		// When: the offer is bought
		const attempt = purchaseOffer(payload, catalog, { account, offer: 'day', key: 'atomic' })
		// Then: it fails, the debit rolled back with the grant, and the credits are intact
		await expect(attempt).rejects.toThrow('grant storage unavailable')
		spy.mockRestore()
		const balance = await balanceOf(payload, catalog, account.id)
		expect([balance.purchased, balance.access.features['vip']]).toStrictEqual([120, false])
		// And: buying again succeeds once
		const bought = await purchaseOffer(payload, catalog, { account, offer: 'day', key: 'atomic' })
		expect(bought).toMatchObject({ ok: true, value: { replayed: false } })
		const after = await balanceOf(payload, catalog, account.id)
		expect(after.purchased).toBe(70)
	}, 60_000)
})

describe.skipIf(!transactional)('concurrent spends', () => {
	it('should serialize concurrent spends on the account sequence', async () => {
		// Given: an account with 100 credits
		const account = await fundedAccount('racer', 100)
		// When: five 30-credit spends race
		const results = await raceSpends(account)
		// Then: three succeed, two are refused for insufficient credits, and ten credits remain
		expect(results.filter((result) => result.ok)).toHaveLength(3)
		expect(results.filter((result) => !result.ok)).toHaveLength(2)
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(10)
	}, 60_000)
})
