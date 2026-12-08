/**
 * @description Charged collections against a real in-memory Payload. In reservation mode a create
 * names a held reservation in a hidden field: billing checks it is held, its account pays for the
 * write and it was made for the write's key, then captures it with the write. In debit mode billing
 * reserves the write's cost before it is stored and captures it after, once per key.
 */

import type { CollectionConfig } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootCredits } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { payload3OnMongo } from './test-db.js'

const open = { create: () => true, read: () => true }
const renders: CollectionConfig = {
	slug: 'renders',
	access: open,
	fields: [{ name: 'job', type: 'text', required: true }],
}
const refusedMessage = z.object({ message: z.string() })
const refusalSchema = z.object({ errors: z.array(refusedMessage) })
const jobSchema = z.object({ job: z.string() })
const accountRow = z.object({ purchased: z.number(), heldCredits: z.number() })
const accountsSchema = z.object({ accounts: z.array(accountRow) })

const exports: CollectionConfig = {
	slug: 'exports',
	access: open,
	fields: [
		{ name: 'job', type: 'text', required: true },
		{ name: 'pages', type: 'number', required: true },
		{ name: 'owner', type: 'text' },
	],
	hooks: {
		afterChange: [
			({ doc }) => {
				const saved: unknown = doc
				if (jobSchema.parse(saved).job === 'boom') {
					throw new Error('The export could not be filed.')
				}
				return saved
			},
		],
	},
}

const text = (value: unknown) => z.string().parse(value)

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits(undefined, {
		host: { collections: [renders, exports] },
		charges: {
			renders: {
				mode: 'reservation',
				meter: 'render',
				key: (data) => `render:${text(data['job'])}`,
			},
			exports: {
				mode: 'debit',
				meter: 'render',
				quantity: (data) => z.number().parse(data['pages']),
				key: (data) => `export:${text(data['job'])}`,
				account: (data) => (data['owner'] === undefined ? undefined : text(data['owner'])),
			},
		},
	})
})

afterAll(async () => {
	await harness.payload.destroy()
})

const reserved = z.object({ reservation: z.string() })

/** @description A person with 120 coins and a reservation the service made for `job`'s render. */
async function withReservation(name: string, job: string, quantity = 3) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	const debited = await harness.call('/billing/debit', {
		headers: harness.service.headers,
		body: { userId: buyer.userId, key: `render:${job}`, meter: 'render', quantity, reserve: true },
	})
	return { buyer, reservation: reserved.parse(debited.body).reservation }
}

/** @description The reservation's status and units kept, as the service reads it. */
async function standing(reservation: string) {
	const read = await harness.call(`/billing/reservations/${reservation}`, {
		headers: harness.service.headers,
	})
	return [read.body['status'], read.body['capturedQuantity']]
}

/** @description The message of a refused REST write. */
const refusal = (body: Record<string, unknown>) => refusalSchema.parse(body).errors[0]?.message

// Payload 3's MongoDB adapter breaks the session on these writes (TESTING.md, known issue).
describe.skipIf(payload3OnMongo())('a reservation-mode collection', () => {
	it('should capture the reservation the service saves a result with', async () => {
		// Given: a reservation of three renders for job a1
		const { buyer, reservation } = await withReservation('ada', 'a1')
		// When: the service saves job a1's render naming it
		const saved = await harness.call('/renders', {
			headers: harness.service.headers,
			body: { job: 'a1', billingReservation: reservation },
		})
		// Then: the render is stored and the reservation captured
		expect(saved.status).toBe(201)
		await expect(standing(reservation)).resolves.toStrictEqual(['captured', 3])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 117 })
	})

	it('should capture when a member of the reservation’s account saves it', async () => {
		// Given: a reservation of two renders for job b1
		const { buyer, reservation } = await withReservation('bea', 'b1', 2)
		// When: the member saves the render
		const saved = await harness.call('/renders', {
			headers: buyer.headers,
			body: { job: 'b1', billingReservation: reservation },
		})
		// Then: it is captured
		expect([saved.status, ...(await standing(reservation))]).toStrictEqual([201, 'captured', 2])
	})

	// @lat: [[tests#Charged collections#Reservation for another key refused]]
	it('should refuse a reservation made for another key, and leave it held', async () => {
		// Given: a reservation for job c1
		const { reservation } = await withReservation('cy', 'c1')
		// When: the service saves job c2 naming it
		const saved = await harness.call('/renders', {
			headers: harness.service.headers,
			body: { job: 'c2', billingReservation: reservation },
		})
		// Then: it is refused and the reservation stays held
		expect([saved.status, ...(await standing(reservation))]).toStrictEqual([409, 'held', 0])
	})

	it('should refuse a member using another account’s reservation', async () => {
		// Given: a reservation of one person's, and another person
		const { reservation } = await withReservation('dee', 'd1')
		const stranger = await harness.person('eve')
		// When: the stranger saves the render naming it
		const saved = await harness.call('/renders', {
			headers: stranger.headers,
			body: { job: 'd1', billingReservation: reservation },
		})
		// Then: it is refused and the reservation stays held
		expect([saved.status, ...(await standing(reservation))]).toStrictEqual([403, 'held', 0])
	})

	it('should refuse a write with no reservation, or one that ended', async () => {
		// Given: a released reservation
		const { reservation } = await withReservation('fay', 'f1')
		await harness.call(`/billing/reservations/${reservation}/release`, {
			headers: harness.service.headers,
			body: {},
		})
		// When: the service saves a render without one, then with the released one
		const missing = await harness.call('/renders', {
			headers: harness.service.headers,
			body: { job: 'f1' },
		})
		const ended = await harness.call('/renders', {
			headers: harness.service.headers,
			body: { job: 'f1', billingReservation: reservation },
		})
		// Then: both are refused
		expect([missing.status, ended.status]).toStrictEqual([400, 409])
		expect(refusal(ended.body)).toMatch(/ended/u)
	})
})

describe.skipIf(payload3OnMongo())('a debit-mode collection', () => {
	// @lat: [[tests#Charged collections#Debit charged once per key]]
	it('should charge the session payer for the write, once per key', async () => {
		// Given: a person with 120 coins
		const buyer = await harness.person('gus')
		await harness.recordPack(buyer.account)
		// When: they save a four-page export, then save the same job again
		const first = await harness.call('/exports', {
			headers: buyer.headers,
			body: { job: 'g1', pages: 4 },
		})
		const again = await harness.call('/exports', {
			headers: buyer.headers,
			body: { job: 'g1', pages: 4 },
		})
		// Then: both are stored and four coins are charged once
		expect([first.status, again.status]).toStrictEqual([201, 201])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 116 })
	})

	// @lat: [[tests#Charged collections#Unpayable write stores nothing]]
	it('should refuse a write the payer cannot pay for, storing nothing', async () => {
		// Given: a person with 120 coins
		const buyer = await harness.person('hal')
		await harness.recordPack(buyer.account)
		// When: they save a 500-page export
		const saved = await harness.call('/exports', {
			headers: buyer.headers,
			body: { job: 'h1', pages: 500 },
		})
		// Then: it is refused as unaffordable and nothing is stored or held
		const stored = await harness.payload.count({
			collection: 'exports',
			where: { job: { equals: 'h1' } },
		})
		expect([saved.status, stored.totalDocs]).toStrictEqual([402, 0])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 120 })
	})

	it('should charge the account the collection names when the service writes', async () => {
		// Given: a person with 120 coins
		const buyer = await harness.person('ivy')
		await harness.recordPack(buyer.account)
		// When: the service saves an export for their account, and one naming no account
		const named = await harness.call('/exports', {
			headers: harness.service.headers,
			body: { job: 'i1', pages: 2, owner: buyer.account },
		})
		const unnamed = await harness.call('/exports', {
			headers: harness.service.headers,
			body: { job: 'i2', pages: 2 },
		})
		// Then: their account pays for the first, and the second is refused
		expect([named.status, unnamed.status]).toStrictEqual([201, 400])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 118 })
	})

	it('should refund the reserve when the write fails after it', async () => {
		// Given: a person with 120 coins, and an export the host fails after it is stored
		const buyer = await harness.person('jon')
		await harness.recordPack(buyer.account)
		// When: they save it
		const saved = await harness.call('/exports', {
			headers: buyer.headers,
			body: { job: 'boom', pages: 5 },
		})
		// Then: the write fails and the five coins come back
		const snapshot = await harness.call('/billing/accounts', { headers: buyer.headers })
		const { accounts } = accountsSchema.parse(snapshot.body)
		expect(saved.status).toBeGreaterThanOrEqual(400)
		expect(accounts[0]).toStrictEqual({ purchased: 120, heldCredits: 0 })
	})
})
