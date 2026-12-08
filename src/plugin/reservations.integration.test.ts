/**
 * @description The reservation lifecycle through `createAccountAccess` against a real in-memory
 * Payload: a charge, and a reservation that is captured in full or in part, released (a refund
 * whatever its policy), failed under its policy, extended, or left to lapse, which fails it. Each
 * ending is written once: a repeat replays it and a different ending is refused. A reservation is
 * found only for its own account, and its terms are checked when it is made.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { FailurePolicy } from '../index.js'
import { balanceOf } from './balance.js'
import { bootCredits, catalog } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { createAccountAccess } from './product-access.js'

let harness: CreditsHarness
const billing = createAccountAccess(catalog)
const MINUTE = 60_000
const extendedSchema = z.object({ ok: z.literal(true), value: z.object({ expiresAt: z.date() }) })

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description A person with 120 coins (100 paid, 20 bonus) and their purchased balance. */
async function funded(name: string) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	const purchased = async (now?: Date) => {
		const balance = await balanceOf(harness.payload, catalog, buyer.account, now)
		return balance.purchased
	}
	return { account: buyer.account, purchased }
}

/** @description Reserves `quantity` renders for the account, under its own terms. */
async function reserved(
	account: string,
	key: string,
	quantity: number,
	terms: { readonly ttlMinutes?: number; readonly onFailure?: FailurePolicy } = {},
) {
	const result = await billing.reserve(harness.payload, {
		account,
		key,
		meter: 'render',
		quantity,
		...terms,
	})
	if (!result.ok) {
		throw new Error(`The reservation was refused: ${result.error.code}`)
	}
	return result.value
}

describe('charging and reserving', () => {
	it('should charge a metered action at once, once per key', async () => {
		// Given: a person with 120 coins
		const buyer = await funded('ada')
		// When: three renders are charged, and the same key again
		const first = await billing.charge(harness.payload, {
			account: buyer.account,
			key: 'charge-1',
			meter: 'render',
			quantity: 3,
		})
		const again = await billing.charge(harness.payload, {
			account: buyer.account,
			key: 'charge-1',
			meter: 'render',
			quantity: 3,
		})
		// Then: three coins are spent once
		expect(first.ok).toBe(true)
		expect(again).toMatchObject({ ok: true, value: { replayed: true } })
		await expect(buyer.purchased()).resolves.toBe(117)
	})

	it('should hold what a reservation will charge, with its expiry and policy', async () => {
		// Given: a person with 120 coins
		const buyer = await funded('grace')
		// When: four renders are reserved for 20 minutes, keeping one if the work fails
		const before = Date.now()
		const hold = await reserved(buyer.account, 'render-g', 4, {
			ttlMinutes: 20,
			onFailure: { capture: 1 },
		})
		// Then: the four coins are held, and the reservation says how it ends
		await expect(buyer.purchased()).resolves.toBe(116)
		expect(hold).toMatchObject({
			account: buyer.account,
			operation: 'render-g',
			meter: 'render',
			quantity: 4,
			credits: 4,
			status: 'held',
			capturedQuantity: 0,
			onFailure: { capture: 1 },
		})
		expect(hold.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 20 * MINUTE)
	})

	it('should refuse a reservation longer than a day', async () => {
		// Given: a person with 120 coins
		const buyer = await funded('hedy')
		// When: renders are reserved for longer than a day
		const refused = await billing.reserve(harness.payload, {
			account: buyer.account,
			key: 'too-long',
			meter: 'render',
			quantity: 1,
			ttlMinutes: 1441,
		})
		// Then: it is refused and nothing is held
		expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_RESERVATION' } })
		await expect(buyer.purchased()).resolves.toBe(120)
	})
})

describe('ending a reservation', () => {
	// @lat: [[tests#Reservations#Capture once and replay]]
	it('should capture all of a reservation once, and replay a repeat', async () => {
		// Given: four reserved renders
		const buyer = await funded('kay')
		const hold = await reserved(buyer.account, 'render-k', 4)
		// When: the reservation is captured twice
		const first = await billing.capture(harness.payload, { reservation: hold.id })
		const again = await billing.capture(harness.payload, { reservation: hold.id })
		// Then: four coins stay spent and both answers say captured
		expect([first, again]).toMatchObject([
			{ ok: true, value: { status: 'captured' } },
			{ ok: true, value: { status: 'captured' } },
		])
		await expect(buyer.purchased()).resolves.toBe(116)
	})

	// @lat: [[tests#Reservations#Partial capture returns the rest]]
	it('should keep only the units a partial capture names and return the rest', async () => {
		// Given: four reserved renders
		const buyer = await funded('lin')
		const hold = await reserved(buyer.account, 'render-l', 4)
		// When: one render is captured
		const captured = await billing.capture(harness.payload, { reservation: hold.id, quantity: 1 })
		// Then: one coin is spent, three are back, and the reservation records one kept
		expect(captured).toMatchObject({ ok: true, value: { status: 'captured', capturedQuantity: 1 } })
		await expect(buyer.purchased()).resolves.toBe(119)
	})

	it('should refund a released reservation, whatever its failure policy', async () => {
		// Given: four reserved renders that keep everything if they fail
		const buyer = await funded('mae')
		const hold = await reserved(buyer.account, 'render-m', 4, { onFailure: 'capture' })
		// When: the reservation is released
		const released = await billing.release(harness.payload, { reservation: hold.id })
		// Then: all four coins are back
		expect(released).toMatchObject({ ok: true, value: { status: 'released', capturedQuantity: 0 } })
		await expect(buyer.purchased()).resolves.toBe(120)
	})

	// @lat: [[tests#Reservations#Failure policy applied on failure]]
	it('should keep what the failure policy says when the work fails', async () => {
		// Given: two reservations of four renders, one refunding on failure and one keeping a render
		const buyer = await funded('nan')
		const refunds = await reserved(buyer.account, 'render-n1', 4)
		const keeps = await reserved(buyer.account, 'render-n2', 4, { onFailure: { capture: 1 } })
		// When: both fail
		const failed = [
			await billing.fail(harness.payload, { reservation: refunds.id }),
			await billing.fail(harness.payload, { reservation: keeps.id }),
		]
		// Then: the first refunds all four, the second keeps one
		expect(failed).toMatchObject([
			{ ok: true, value: { status: 'released', capturedQuantity: 0 } },
			{ ok: true, value: { status: 'captured', capturedQuantity: 1 } },
		])
		await expect(buyer.purchased()).resolves.toBe(119)
	})

	// @lat: [[tests#Reservations#Different ending refused]]
	it('should refuse a different ending once a reservation has ended', async () => {
		// Given: four reserved renders, released
		const buyer = await funded('ola')
		const hold = await reserved(buyer.account, 'render-o', 4)
		await billing.release(harness.payload, { reservation: hold.id })
		// When: it is captured afterwards
		const late = await billing.capture(harness.payload, { reservation: hold.id })
		// Then: the capture is refused and the coins stay refunded
		expect(late).toMatchObject({ ok: false, error: { code: 'RESERVATION_ENDED' } })
		await expect(buyer.purchased()).resolves.toBe(120)
	})

	it('should refuse to capture more than was reserved', async () => {
		// Given: four reserved renders
		const buyer = await funded('pia')
		const hold = await reserved(buyer.account, 'render-p', 4)
		// When: five are captured
		const over = await billing.capture(harness.payload, { reservation: hold.id, quantity: 5 })
		// Then: it is refused and the four stay held
		expect(over).toMatchObject({ ok: false, error: { code: 'INVALID_RESERVATION' } })
		await expect(billing.reservation(harness.payload, hold.id)).resolves.toMatchObject({
			status: 'held',
		})
	})

	// @lat: [[tests#Reservations#Another account's reservation not found]]
	it('should not find a reservation for another account', async () => {
		// Given: four renders reserved by one person, and another person's account
		const owner = await funded('quinn')
		const other = await funded('rae')
		const hold = await reserved(owner.account, 'render-q', 4)
		// When: the other account captures it
		const stolen = await billing.capture(harness.payload, {
			reservation: hold.id,
			account: other.account,
		})
		// Then: it is not found, and the reservation stays held
		expect(stolen).toMatchObject({ ok: false, error: { code: 'UNKNOWN_RESERVATION' } })
		await expect(billing.reservation(harness.payload, hold.id)).resolves.toMatchObject({
			status: 'held',
		})
	})
})

describe('expiry', () => {
	it('should fail a lapsed reservation under its policy', async () => {
		// Given: two one-minute reservations of four renders, one refunding and one keeping all
		const buyer = await funded('sam')
		const refunds = await reserved(buyer.account, 'render-s1', 4, { ttlMinutes: 1 })
		const keeps = await reserved(buyer.account, 'render-s2', 4, {
			ttlMinutes: 1,
			onFailure: 'capture',
		})
		// When: both are read two minutes later
		const later = new Date(Date.now() + 2 * MINUTE)
		const read = [
			await billing.reservation(harness.payload, refunds.id, later),
			await billing.reservation(harness.payload, keeps.id, later),
		]
		// Then: both expired; the first refunded its four coins and the second kept its four
		expect(
			read.map((reservation) => [reservation?.status, reservation?.capturedQuantity]),
		).toStrictEqual([
			['expired', 0],
			['expired', 4],
		])
		await expect(buyer.purchased(later)).resolves.toBe(116)
	})

	it('should keep an extended reservation held past its first expiry', async () => {
		// Given: a one-minute reservation of four renders
		const buyer = await funded('tom')
		const hold = await reserved(buyer.account, 'render-t', 4, { ttlMinutes: 1 })
		// When: it is extended to 30 minutes, then read two minutes later
		const extended = await billing.extend(harness.payload, { reservation: hold.id, ttlMinutes: 30 })
		const later = await billing.reservation(
			harness.payload,
			hold.id,
			new Date(Date.now() + 2 * MINUTE),
		)
		// Then: it is still held, with its new expiry
		const { value: held } = extendedSchema.parse(extended)
		expect(held.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * MINUTE)
		expect(later?.status).toBe('held')
	})
})
