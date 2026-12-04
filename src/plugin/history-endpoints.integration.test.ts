/**
 * @description An account's billing history over HTTP against a real in-memory Payload: its ledger
 * newest first, a page at a time; its payments; and its subscription. Members of the account and
 * staff read it; anyone else is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { historyPageSchema, paymentsPageSchema, subscriptionResponseSchema } from '../http.js'
import { bootCredits } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { recordSubscription } from './subscription-records.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description A person who bought the coin pack and spent `spends` single coins. */
async function spender(name: string, spends: number) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	for (let n = 0; n < spends; n += 1) {
		await harness.spend(buyer.userId, 1, `${name}:${String(n)}`)
	}
	return buyer
}

describe('GET /accounts/:id/ledger', () => {
	it('should page through an account’s ledger newest first', async () => {
		// Given: a person who bought a pack and spent three times
		const buyer = await spender('ada', 3)
		const path = `/billing/accounts/${buyer.account}/ledger`
		// When: they read it two rows at a time
		const first = historyPageSchema.parse((await harness.call(`${path}?limit=2`, { headers: buyer.headers })).body)
		const second = historyPageSchema.parse(
			(await harness.call(`${path}?limit=2&cursor=${String(first.nextCursor)}`, { headers: buyer.headers })).body,
		)
		// Then: the spends come newest first, then the purchase, and the last page has no cursor
		const kinds = [...first.entries, ...second.entries].map((entry) => [entry.kind, entry.label ?? null])
		expect(kinds).toStrictEqual([
			['spend', 'Episode'],
			['spend', 'Episode'],
			['spend', 'Episode'],
			['purchase', '100 coins'],
		])
		expect([first.nextCursor === null, second.nextCursor]).toStrictEqual([false, null])
	})

	it('should show the ledger to staff and refuse a stranger', async () => {
		// Given: a person's account, and someone else
		const buyer = await spender('bea', 0)
		const stranger = await harness.person('cy')
		const path = `/billing/accounts/${buyer.account}/ledger`
		// When: staff and the stranger read it
		const staff = await harness.call(path, { headers: harness.staff.headers })
		const other = await harness.call(path, { headers: stranger.headers })
		// Then: staff see it and the stranger is refused
		expect([staff.status, other.status]).toStrictEqual([200, 403])
	})

	it('should refuse a caller who is not signed in', async () => {
		// Given / When: an anonymous read
		const anonymous = await harness.call('/billing/accounts/1/ledger')
		// Then: it asks them to sign in
		expect(anonymous.status).toBe(401)
	})
})

describe('GET /accounts/:id/payments', () => {
	it('should list an account’s payments', async () => {
		// Given: a person who bought the coin pack
		const buyer = await spender('dee', 0)
		// When: they read their payments
		const read = await harness.call(`/billing/accounts/${buyer.account}/payments`, {
			headers: buyer.headers,
		})
		// Then: the pack is there, confirmed, with its bonus
		const page = paymentsPageSchema.parse(read.body)
		expect(page.payments).toMatchObject([{ pack: 'coins', status: 'confirmed', credits: 120 }])
		expect(page.nextCursor).toBeNull()
	})
})

describe('GET /accounts/:id/subscription', () => {
	it('should answer the account’s subscription, or none', async () => {
		// Given: one person with a subscription and one without
		const subscribed = await spender('eve', 0)
		const plain = await spender('fay', 0)
		await recordSubscription(harness.payload, {
			account: subscribed.account,
			provider: 'stripe',
			reference: 'sub_eve',
			plan: 'vip',
			status: 'active',
			annual: false,
			periodStart: new Date('2026-12-01T00:00:00Z'),
			periodEnd: new Date('2027-01-01T00:00:00Z'),
			trialEnd: undefined,
			cancelAt: undefined,
			scheduledChange: undefined,
		})
		// When: each reads theirs
		const read = async (person: typeof plain) =>
			subscriptionResponseSchema.parse(
				(await harness.call(`/billing/accounts/${person.account}/subscription`, { headers: person.headers })).body,
			)
		// Then: one has the active plan and the other none
		expect([await read(subscribed), await read(plain)]).toMatchObject([
			{ subscription: { plan: 'vip', status: 'active', periodEnd: '2027-01-01T00:00:00.000Z' } },
			{ subscription: null },
		])
	})
})
