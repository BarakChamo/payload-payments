/**
 * @description Proves offers bought with credits against a real in-memory Payload: a purchase is
 * charged once and grants access, buying again extends it, a failed grant write is repaired by
 * replaying the key, and an account that cannot pay is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { balanceOf } from './balance.js'
import { accountOf, bootCredits, catalog, grantEnd, origin } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { purchaseOffer } from './offers.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

describe('offers', () => {
	it('should buy access with credits once, and extend it when bought again', async () => {
		// Given: a person with 120 coins
		const buyer = await harness.person('alan')
		await harness.recordPack(buyer.account)
		const buy = async (key: string) =>
			harness.call('/billing/offers/purchase', {
				headers: { ...buyer.headers, origin },
				body: { accountId: buyer.account, offer: 'day', key },
			})
		// When: a day pass is bought, replayed, then bought again with a new key
		const first = await buy('pass-1')
		const replay = await buy('pass-1')
		const second = await buy('pass-2')
		// Then: 100 coins are spent, the feature is on, and the second day starts when the first ends
		expect([first.status, replay.body['replayed'], second.status]).toStrictEqual([200, true, 200])
		expect(grantEnd(second) - grantEnd(first)).toBe(86_400_000)
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect([balance.purchased, balance.access.features['vip']]).toStrictEqual([20, true])
	})

	it('should charge once and grant access when a purchase is retried after the grant failed', async () => {
		// Given: a person with coins and a grant write that fails once. Without transactions (SQLite)
		// the debit stays and the retry replays it; with them (Postgres, MongoDB) the debit rolled
		// back and the retry charges once (see transactions.integration.test.ts)
		const buyer = await harness.person('john')
		await harness.recordPack(buyer.account)
		const spy = harness.failGrantWrites()
		const purchase = { account: accountOf(buyer.account), offer: 'day', key: 'broken' }
		// When: the offer is bought, fails, and is bought again with the same key
		await expect(purchaseOffer(harness.payload, catalog, purchase)).rejects.toThrow(
			'grant storage unavailable',
		)
		spy.mockRestore()
		const replayed = await purchaseOffer(harness.payload, catalog, purchase)
		// Then: either way, the buyer paid 50 coins once and the access now exists
		expect(replayed).toMatchObject({ ok: true, value: { credits: 50 } })
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect([balance.purchased, balance.access.features['vip']]).toStrictEqual([70, true])
	})

	it('should refuse an offer the account cannot pay for', async () => {
		// Given: a person with no coins
		const buyer = await harness.person('ken')
		// When: a day pass is bought
		const refused = await purchaseOffer(harness.payload, catalog, {
			account: accountOf(buyer.account),
			offer: 'day',
			key: 'broke',
		})
		// Then: it is refused with the price and the balance
		expect(refused).toMatchObject({
			ok: false,
			error: { code: 'INSUFFICIENT_CREDITS', required: 50, available: 0 },
		})
	})
})
