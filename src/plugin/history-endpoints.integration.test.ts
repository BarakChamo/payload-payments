/**
 * @description An account's billing history over HTTP against a real in-memory Payload: its ledger
 * newest first, a page at a time; its payments; and its subscription. Members of the account and
 * staff read it; anyone else is refused.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { historyPageSchema, paymentsPageSchema, subscriptionResponseSchema } from '../http.js'
import { bootCredits } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { accountRef } from './ports.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { recordSubscription } from './subscription-records.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description The body of a GET sent with `headers`. */
async function getBody(path: string, headers: Record<string, string>) {
	const response = await harness.call(path, { headers })
	return response.body
}

/**
 * @description Every entry of a ledger read `limit` rows at a time, following cursors for at most
 * `maxPages`.
 */
async function readThrough(
	path: string,
	headers: Record<string, string>,
	limit: number,
	maxPages: number,
) {
	const entries = []
	let cursor: string | null = ''
	// Bounded by maxPages.
	for (let page = 0; page < maxPages && cursor !== null; page += 1) {
		const query = cursor === '' ? `?limit=${limit}` : `?limit=${limit}&cursor=${cursor}`
		const next = historyPageSchema.parse(await getBody(`${path}${query}`, headers))
		entries.push(...next.entries)
		cursor = next.nextCursor
	}
	return entries
}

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
		const first = historyPageSchema.parse(await getBody(`${path}?limit=2`, buyer.headers))
		const second = historyPageSchema.parse(
			await getBody(`${path}?limit=2&cursor=${String(first.nextCursor)}`, buyer.headers),
		)
		// Then: the spends come newest first, then the purchase, and the last page has no cursor
		const kinds = [...first.entries, ...second.entries].map((entry) => [entry.kind, entry.label])
		expect(kinds).toStrictEqual([
			['spend', 'Episode'],
			['spend', 'Episode'],
			['spend', 'Episode'],
			['purchase', '100 coins'],
		])
		expect([first.nextCursor === null, second.nextCursor]).toStrictEqual([false, null])
	})

	it('should label each row and give its credit change as the snapshot’s activity does', async () => {
		// Given: a person who bought a pack, spent a coin, and had two renders reserved then captured
		const buyer = await spender('amy', 1)
		const held = await harness.call('/billing/debit', {
			headers: harness.service.headers,
			body: {
				userId: buyer.userId,
				key: 'amy:render',
				meter: 'render',
				quantity: 2,
				reserve: true,
			},
		})
		const reservation = String(held.body['reservation'])
		await harness.call(`/billing/reservations/${reservation}/capture`, {
			headers: harness.service.headers,
			body: {},
		})
		// When: they read their ledger
		const page = historyPageSchema.parse(
			await getBody(`/billing/accounts/${buyer.account}/ledger`, buyer.headers),
		)
		// Then: each row carries its label and net credits, and the capture is bookkeeping, not activity
		expect(
			page.entries.map((entry) => [entry.display.label, entry.display.credits, entry.activity]),
		).toStrictEqual([
			['Adjustment', 0, false],
			['Renders', -2, true],
			['Episode', -1, true],
			['100 coins', 120, true],
		])
	})

	it('should hide backfilled rows that never counted from members, and flag them for staff', async () => {
		// Given: a person who bought a pack and spent once, with two rows backfilled at −1 and −2
		const buyer = await spender('ava', 1)
		for (const sequence of [-1, -2]) {
			await harness.payload.create({
				collection: DEFAULT_SLUGS.ledger,
				overrideAccess: true,
				context: { billingRuntime: true },
				data: {
					account: accountRef(harness.payload, buyer.account),
					key: `legacy:ava:${String(sequence)}`,
					kind: 'usage',
					sequence,
					revision: `${buyer.account}#${String(sequence)}`,
					meter: 'render',
					quantity: 1,
					note: 'render hold',
				},
			})
		}
		const path = `/billing/accounts/${buyer.account}/ledger`
		// When: the member reads it, and staff page through it one row at a time (four rows, five pages)
		const member = historyPageSchema.parse(await getBody(path, buyer.headers))
		const staff = await readThrough(path, harness.staff.headers, 1, 5)
		// Then: the member sees only the rows that count; staff see all four, the backfill last, flagged
		expect(member.entries.map((entry) => [entry.sequence, entry.counted])).toStrictEqual([
			[2, true],
			[1, true],
		])
		expect(staff.map((entry) => [entry.sequence, entry.counted])).toStrictEqual([
			[2, true],
			[1, true],
			[-1, false],
			[-2, false],
		])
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
				await getBody(`/billing/accounts/${person.account}/subscription`, person.headers),
			)
		// Then: one has the active plan and the other none
		expect([await read(subscribed), await read(plain)]).toMatchObject([
			{ subscription: { plan: 'vip', status: 'active', periodEnd: '2027-01-01T00:00:00.000Z' } },
			{ subscription: null },
		])
	})
})
