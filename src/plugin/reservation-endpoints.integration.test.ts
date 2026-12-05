/**
 * @description The reservation routes over HTTP against a real in-memory Payload: the service
 * reserves with its own terms through `/debit`, reads a reservation as a member or the service, and
 * captures, releases, fails or extends it under `/reservations/:id/*`. The routes answer each
 * reservation error with its status, and only the service ends or extends one.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { reservationSchema } from '../http.js'
import { bootCredits } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

const reserveBody = z.object({ reservation: z.string() })

/** @description A person with 120 coins and a reservation of `quantity` renders the service made. */
async function reservedOver(name: string, quantity: number, terms: Record<string, unknown> = {}) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	const debited = await harness.call('/billing/debit', {
		headers: harness.service.headers,
		body: {
			userId: buyer.userId,
			key: `${name}:1`,
			meter: 'render',
			quantity,
			reserve: true,
			...terms,
		},
	})
	return { buyer, reservation: reserveBody.parse(debited.body).reservation }
}

/** @description The service posts to one of a reservation's routes. */
async function post(reservation: string, action: string, body: Record<string, unknown> = {}) {
	return harness.call(`/billing/reservations/${reservation}/${action}`, {
		headers: harness.service.headers,
		body,
	})
}

describe('reserving over HTTP', () => {
	it('should reserve with the terms the service asks for', async () => {
		// Given / When: the service reserves four renders for 30 minutes, keeping one on failure
		const before = Date.now()
		const { reservation } = await reservedOver('ada', 4, {
			ttlMinutes: 30,
			onFailure: { capture: 1 },
		})
		const read = await harness.call(`/billing/reservations/${reservation}`, {
			headers: harness.service.headers,
		})
		// Then: the reservation holds four renders until 30 minutes from now, keeping one on failure
		const parsed = reservationSchema.parse(read.body)
		expect(parsed).toMatchObject({
			status: 'held',
			quantity: 4,
			onFailure: { capture: 1 },
			released: false,
		})
		expect(Date.parse(parsed.expiresAt) - before).toBeGreaterThanOrEqual(30 * 60_000)
	})

	it('should refuse a reservation longer than a day', async () => {
		// Given: a person with coins
		const buyer = await harness.person('bea')
		await harness.recordPack(buyer.account)
		// When: the service asks for a reservation of 1441 minutes
		const refused = await harness.call('/billing/debit', {
			headers: harness.service.headers,
			body: {
				userId: buyer.userId,
				key: 'bea:1',
				meter: 'render',
				quantity: 1,
				reserve: true,
				ttlMinutes: 1441,
			},
		})
		// Then: it is refused as an invalid reservation, and nothing is held
		expect([refused.status, refused.body['error']]).toMatchObject([
			400,
			{ code: 'INVALID_RESERVATION' },
		])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 120 })
	})
})

describe('reading a reservation over HTTP', () => {
	it('should show a reservation to members of its account and not to others', async () => {
		// Given: a reservation of one person's, and another person
		const { buyer, reservation } = await reservedOver('cy', 2)
		const stranger = await harness.person('dee')
		// When: each reads it
		const own = await harness.call(`/billing/reservations/${reservation}`, {
			headers: buyer.headers,
		})
		const other = await harness.call(`/billing/reservations/${reservation}`, {
			headers: stranger.headers,
		})
		// Then: the member sees it held and the stranger finds nothing
		expect([own.status, own.body['status'], other.status]).toStrictEqual([200, 'held', 404])
	})
})

describe('ending a reservation over HTTP', () => {
	it('should capture part of a reservation and refund the rest', async () => {
		// Given: a reservation of four renders
		const { buyer, reservation } = await reservedOver('eve', 4)
		// When: the service captures one
		const captured = await post(reservation, 'capture', { quantity: 1 })
		// Then: one render stays paid and the other three coins return
		const after = await buyer.current()
		expect([
			captured.status,
			captured.body['status'],
			captured.body['capturedQuantity'],
		]).toStrictEqual([200, 'captured', 1])
		expect(after.purchased).toBe(119)
	})

	it('should release a reservation, and replay the release', async () => {
		// Given: a reservation of two renders
		const { buyer, reservation } = await reservedOver('fay', 2)
		// When: the service releases it twice
		const first = await post(reservation, 'release')
		const again = await post(reservation, 'release')
		// Then: both answer released and the account is whole
		expect([first.body['status'], again.body['status'], again.body['released']]).toStrictEqual([
			'released',
			'released',
			true,
		])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 120 })
	})

	it('should fail a reservation under its policy', async () => {
		// Given: a reservation of three renders that keeps one on failure
		const { reservation } = await reservedOver('gus', 3, { onFailure: { capture: 1 } })
		// When: the service fails it
		const failed = await post(reservation, 'fail')
		// Then: it keeps one render
		expect([failed.status, failed.body['capturedQuantity']]).toStrictEqual([200, 1])
	})

	it('should refuse a different ending once the reservation ended', async () => {
		// Given: a released reservation
		const { reservation } = await reservedOver('hal', 1)
		await post(reservation, 'release')
		// When: the service captures it
		const late = await post(reservation, 'capture')
		// Then: it is refused as ended
		expect([late.status, late.body['error']]).toMatchObject([409, { code: 'RESERVATION_ENDED' }])
	})

	it('should refuse to capture more than was reserved', async () => {
		// Given: a reservation of two renders
		const { reservation } = await reservedOver('ivy', 2)
		// When: the service captures three
		const over = await post(reservation, 'capture', { quantity: 3 })
		// Then: it is refused as invalid
		expect([over.status, over.body['error']]).toMatchObject([400, { code: 'INVALID_RESERVATION' }])
	})

	it('should answer 404 for a reservation that does not exist', async () => {
		// Given / When: the service releases a reservation nobody made
		const missing = await post('hold:nothing', 'release')
		// Then: it is unknown
		expect([missing.status, missing.body['error']]).toMatchObject([
			404,
			{ code: 'UNKNOWN_RESERVATION' },
		])
	})

	it('should let only the service end a reservation', async () => {
		// Given: a member's reservation
		const { buyer, reservation } = await reservedOver('jon', 1)
		// When: the member tries to capture it
		const refused = await harness.call(`/billing/reservations/${reservation}/capture`, {
			headers: buyer.headers,
			body: {},
		})
		// Then: it is forbidden
		expect(refused.status).toBe(403)
	})

	it('should let staff who adjust credits release a reservation', async () => {
		// Given: a member's reservation
		const { buyer, reservation } = await reservedOver('mia', 2)
		// When: staff release it
		const released = await harness.call(`/billing/reservations/${reservation}/release`, {
			headers: harness.staff.headers,
			body: {},
		})
		// Then: it is released and the account is whole
		expect([released.status, released.body['status']]).toStrictEqual([200, 'released'])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 120 })
	})

	it('should keep the old release route', async () => {
		// Given: a reservation
		const { reservation } = await reservedOver('kim', 1)
		// When: the service releases it through `/release`
		const released = await harness.call('/billing/release', {
			headers: harness.service.headers,
			body: { reservation },
		})
		// Then: it answers as before
		expect(released.body).toStrictEqual({ released: true })
	})
})

describe('extending a reservation over HTTP', () => {
	it('should move a held reservation’s expiry', async () => {
		// Given: a ten-minute reservation
		const { reservation } = await reservedOver('lee', 1)
		const before = Date.now()
		// When: the service extends it to an hour
		const extended = await post(reservation, 'extend', { ttlMinutes: 60 })
		// Then: it expires an hour from now
		const parsed = reservationSchema.parse(extended.body)
		expect(Date.parse(parsed.expiresAt) - before).toBeGreaterThanOrEqual(60 * 60_000)
	})
})
