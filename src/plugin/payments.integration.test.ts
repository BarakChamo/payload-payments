/**
 * @description Proves credit-pack payments through a provider other than Stripe against a real
 * in-memory Payload: an explicit price point in a further currency, conversion at a published rate,
 * confirmation granting once, a mismatched charge granting nothing, and payments staff record by
 * hand granting once per key however often, or however concurrently, they are sent, and staff and
 * service routes refusing a request a browser sent with its cookies from outside the app.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { balanceOf } from './balance.js'
import { bootCredits, catalog, origin, referenceOf } from './credits-test-support.js'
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

	// @lat: [[tests#Payment decisions#Different charge grants nothing]]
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

/** @description Staff record a payment of a pack for the account. */
async function record(body: Record<string, unknown>) {
	return harness.call('/billing/payments', { headers: harness.staff.headers, body })
}

describe('payments staff record by hand', () => {
	it('should grant a pack once when staff send the same payment twice', async () => {
		// Given: a person, and a bank transfer staff record with a key
		const buyer = await harness.person('wire')
		const payment = { accountId: buyer.account, pack: 'coins', key: 'transfer-881' }
		// When: staff send it, then send it again
		const first = await record(payment)
		const again = await record(payment)
		// Then: both answer the same confirmed payment, and the pack was granted once
		expect(first).toMatchObject({ status: 200, body: { status: 'confirmed', replayed: false } })
		expect(again).toMatchObject({
			status: 200,
			body: { reference: first.body['reference'], status: 'confirmed', replayed: true },
		})
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect(balance.purchased).toBe(120)
	})

	// @lat: [[tests#Payment decisions#Concurrent duplicate payment grants once]]
	it('should grant a pack once when the same payment is sent twice at once', async () => {
		// Given: a person, and a payment a double-click sends twice
		const buyer = await harness.person('double')
		const payment = { accountId: buyer.account, pack: 'coins', key: 'transfer-882' }
		// When: both requests run concurrently
		const answers = await Promise.all([record(payment), record(payment)])
		// Then: both succeed with one reference and the pack was granted once
		expect(answers.map((answer) => answer.status)).toStrictEqual([200, 200])
		expect(new Set(answers.map((answer) => answer.body['reference'])).size).toBe(1)
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect(balance.purchased).toBe(120)
	})

	// @lat: [[tests#Payment decisions#Payment key reused elsewhere refused]]
	it('should refuse a key already used for another account or pack', async () => {
		// Given: a payment recorded for one person under a key
		const first = await harness.person('payee')
		const second = await harness.person('other-payee')
		await record({ accountId: first.account, pack: 'coins', key: 'transfer-883' })
		// When: the key is sent for another account, then for another pack
		const otherAccount = await record({
			accountId: second.account,
			pack: 'coins',
			key: 'transfer-883',
		})
		const otherPack = await record({ accountId: first.account, pack: 'chest', key: 'transfer-883' })
		// Then: both are refused as conflicts, and the second person was granted nothing
		for (const answer of [otherAccount, otherPack]) {
			expect(answer).toMatchObject({ status: 409, body: { error: { code: 'KEY_CONFLICT' } } })
		}
		const balance = await balanceOf(harness.payload, catalog, second.account)
		expect(balance.purchased).toBe(0)
	})

	it('should refuse a payment without a key', async () => {
		// Given: a person
		const buyer = await harness.person('keyless')
		// When: staff record a payment with no key
		const answer = await record({ accountId: buyer.account, pack: 'coins' })
		// Then: it is refused as invalid, naming what is required
		expect(answer).toMatchObject({
			status: 400,
			body: {
				error: {
					code: 'INVALID_REQUEST',
					message: 'An account, a credit pack and an idempotency key are required.',
				},
			},
		})
	})
})

describe('staff and service routes', () => {
	const elsewhere = 'https://attacker.example'
	const session = { cookie: 'payload-token=session' }

	// @lat: [[tests#Payment decisions#Cross-site staff request refused]]
	it('should refuse a cookie-carrying request from outside the app, and grant nothing', async () => {
		// Given: a person, and requests carrying a staff or service session's cookies from another site
		const buyer = await harness.person('forged')
		// When: a payment is recorded and a debit made from that site
		const recorded = await harness.call('/billing/payments', {
			headers: { ...harness.staff.headers, ...session, origin: elsewhere },
			body: { accountId: buyer.account, pack: 'coins', key: 'cross-site' },
		})
		const debited = await harness.call('/billing/debit', {
			headers: { ...harness.service.headers, ...session, origin: elsewhere },
			body: { userId: buyer.userId, credits: 1, label: 'Episode', key: 'cross-site' },
		})
		// Then: both are refused, and the account holds nothing
		for (const answer of [recorded, debited]) {
			expect(answer).toMatchObject({
				status: 400,
				body: {
					error: { code: 'INVALID_REQUEST', message: 'Send this request from the application.' },
				},
			})
		}
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect(balance.purchased).toBe(0)
	})

	it('should accept a cookie-carrying request from the app, and one that authenticates by header', async () => {
		// Given: a person
		const buyer = await harness.person('trusted')
		// When: staff record a payment from the app, and again by header from another site
		const fromApp = await harness.call('/billing/payments', {
			headers: { ...harness.staff.headers, ...session, origin },
			body: { accountId: buyer.account, pack: 'coins', key: 'from-app' },
		})
		const byHeader = await harness.call('/billing/payments', {
			headers: {
				...harness.staff.headers,
				...session,
				origin: elsewhere,
				authorization: 'users API-Key staff-key',
			},
			body: { accountId: buyer.account, pack: 'coins', key: 'by-header' },
		})
		// Then: both are recorded
		expect([fromApp.status, byHeader.status]).toStrictEqual([200, 200])
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect(balance.purchased).toBe(240)
	})
})
