/**
 * @description Proves credit-pack payments through a provider other than Stripe against a real
 * in-memory Payload: an explicit price point in a further currency, conversion at a published rate,
 * confirmation granting once, and a mismatched charge granting nothing.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { bootCredits, origin, referenceOf } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { paymentByReference } from './payments.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description Starts a wallet checkout for a buyer. */
async function checkout(
	buyer: { readonly headers: Record<string, string>; readonly account: string },
	body: Record<string, unknown>,
) {
	return harness.call('/billing/credit-packs/checkout', {
		headers: { ...buyer.headers, origin },
		body: { accountId: buyer.account, ...body },
	})
}

describe('payments through another provider', () => {
	it('should sell in a further currency without Stripe and grant once however often it confirms', async () => {
		// Given: a buyer, the wallet provider and an explicit NGN price
		const buyer = await harness.person('chinua')
		const snapshot = await buyer.read()
		expect(snapshot.providers).toStrictEqual([{ name: 'wallet', currencies: ['ngn', 'ghs'] }])
		// When: they check out in NGN, pay, and the wallet notifies billing twice
		const started = await checkout(buyer, { pack: 'coins', currency: 'ngn' })
		const reference = referenceOf(started)
		const first = await harness.payByWallet(reference)
		const second = await harness.notify(harness.wallet.notice({ type: 'payment', reference }))
		// Then: the quote was snapshotted, and 120 coins were granted once
		expect([first, second]).toStrictEqual([200, 200])
		await expect(paymentByReference(harness.payload, reference)).resolves.toMatchObject({
			provider: 'wallet',
			currency: 'ngn',
			amount: 750_000,
			amountInPrimary: 499,
			status: 'confirmed',
		})
		const account = await buyer.current()
		expect(account.purchased).toBe(120)
	})

	it('should convert a price without an explicit point, and refuse what no provider or rate supports', async () => {
		// Given: a buyer, a GHS rate of 15.5 and no NGN rate
		const buyer = await harness.person('kofi')
		// When: the chest is bought in GHS, NGN, EUR and USD
		const ghs = await checkout(buyer, { pack: 'chest', currency: 'ghs' })
		const ngn = await checkout(buyer, { pack: 'chest', currency: 'ngn' })
		const eur = await checkout(buyer, { pack: 'chest', currency: 'eur' })
		const usd = await checkout(buyer, { pack: 'chest' })
		// Then: GHS converts $19.99 to GH₵309.85 and rounds up to GH₵310, NGN has no rate,
		// And neither EUR nor USD has a provider here
		await expect(paymentByReference(harness.payload, referenceOf(ghs))).resolves.toMatchObject({
			amount: 31_000,
			rate: 15.5,
			priceSource: 'test-rates',
		})
		expect([ngn.status, ngn.body['error']]).toStrictEqual([
			503,
			expect.objectContaining({ code: 'RATE_UNAVAILABLE' }),
		])
		expect([eur.status, usd.status]).toStrictEqual([400, 400])
	})

	it('should grant nothing when the provider charged a different amount', async () => {
		// Given: a pending NGN payment
		const buyer = await harness.person('wole')
		const started = await checkout(buyer, { pack: 'coins', currency: 'ngn' })
		const reference = referenceOf(started)
		// When: the wallet took a smaller charge and says so
		const notified = await harness.payByWallet(reference, { amount: 1, currency: 'NGN' })
		// Then: the notice is acknowledged, no credits are granted and the payment is closed for an
		// Operator to refund
		expect(notified).toBe(200)
		const account = await buyer.current()
		expect(account.purchased).toBe(0)
		await expect(paymentByReference(harness.payload, reference)).resolves.toMatchObject({
			status: 'failed',
		})
	})
})
