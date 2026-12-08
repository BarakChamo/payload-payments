/**
 * @description Proves the server-side credit commerce product code calls through
 * `createAccountAccess` against a real in-memory Payload: balance reads that sweep expiry, offers
 * bought with credits, and a product-run payment flow (an in-app store receipt) that quotes,
 * confirms once and refunds through the same operations a provider webhook uses.
 */

import { invariant } from '@tenets/invariant'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { bootCredits, catalog, origin } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { createAccountAccess } from './product-access.js'
import { fixedRates } from './rates.js'

const DAY_MS = 86_400_000
const access = createAccountAccess(catalog)
const rates = fixedRates('test-rates', { ghs: 15.5 })

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description Grants an account paid and bonus coins as a product event would. */
async function grant(account: string, key: string, grants: Record<string, number>) {
	const granted = await access.credit(harness.payload, { account, key, grants, reason: 'daily' })
	invariant(granted.ok, 'A product grant issues once per key.')
}

describe('createAccountAccess.balance', () => {
	it('should report credits per type with the next expiry, and refuse an unknown account', async () => {
		// Given: an account granted 30 paid and 10 bonus coins
		const { account } = await harness.person('balance-reader')
		await grant(account, `balance:${account}`, { paid: 30, bonus: 10 })
		// When: product code reads its balance and one for an account that does not exist
		const read = await access.balance(harness.payload, account)
		const missing = await access.balance(harness.payload, '999999')
		// Then: 40 coins split by type, bonus expiring in 30 days, nothing owed or held
		invariant(read.ok, 'The account exists.')
		expect(read.value).toMatchObject({ credits: 40, debt: 0, held: 0 })
		expect(read.value.balances.map((entry) => [entry.type, entry.credits])).toStrictEqual([
			['paid', 30],
			['bonus', 10],
		])
		expect(read.value.balances[1]?.nextExpiry?.credits).toBe(10)
		expect(missing).toStrictEqual({
			ok: false,
			error: { code: 'NO_BILLING_ACCOUNT', message: 'That account does not exist.' },
		})
	})

	it('should write off expired lots once when a scheduled job reads the account', async () => {
		// Given: an account holding 5 paid and 8 bonus coins
		const { account } = await harness.person('swept')
		await grant(account, `sweep:${account}`, { paid: 5, bonus: 8 })
		// When: a job reads the balance twice, 31 days later
		const later = new Date(Date.now() + 31 * DAY_MS)
		const first = await access.balance(harness.payload, account, later)
		const second = await access.balance(harness.payload, account, later)
		// Then: the bonus lot expired with one write-off row, and the paid coins remain
		expect([first, second]).toMatchObject([
			{ ok: true, value: { credits: 5 } },
			{ ok: true, value: { credits: 5 } },
		])
		await expect(harness.expiriesOf(account)).resolves.toStrictEqual([['1', 8]])
	})
})

describe('createAccountAccess.buyOffer', () => {
	it('should buy access with credits once per key and refuse a short balance', async () => {
		// Given: one account with 60 coins and another with 10
		const rich = await harness.person('offer-rich')
		const poor = await harness.person('offer-poor')
		await grant(rich.account, `offer-rich:${rich.account}`, { paid: 60 })
		await grant(poor.account, `offer-poor:${poor.account}`, { paid: 10 })
		// When: each buys the day offer, the first twice under one key
		const bought = await access.buyOffer(harness.payload, {
			account: rich.account,
			offer: 'day',
			key: 'day-1',
		})
		const replay = await access.buyOffer(harness.payload, {
			account: rich.account,
			offer: 'day',
			key: 'day-1',
		})
		const short = await access.buyOffer(harness.payload, {
			account: poor.account,
			offer: 'day',
			key: 'day-1',
		})
		// Then: 50 coins bought VIP once, and the short account was refused with what it needed
		expect([bought, replay]).toMatchObject([
			{ ok: true, value: { replayed: false } },
			{ ok: true, value: { replayed: true } },
		])
		const read = await access.balance(harness.payload, rich.account)
		invariant(read.ok, 'The account exists.')
		expect(read.value.credits).toBe(10)
		const vip = await access.read(harness.payload, rich.account)
		expect(vip.hasFeature('vip')).toBe(true)
		expect(short).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_CREDITS' } })
	})

	it('should replay a purchase the endpoint made under the same key', async () => {
		// Given: a funded account that bought the day offer in the app under key `app-1`
		const buyer = await harness.person('offer-both')
		await grant(buyer.account, `offer-both:${buyer.account}`, { paid: 60 })
		const endpoint = await harness.call('/billing/offers/purchase', {
			headers: { ...buyer.headers, origin },
			body: { accountId: buyer.account, offer: 'day', key: 'app-1' },
		})
		// When: product code buys it again under the same key
		const server = await access.buyOffer(harness.payload, {
			account: buyer.account,
			offer: 'day',
			key: 'app-1',
		})
		// Then: the second purchase replays the first and spends nothing more
		expect(endpoint.body['replayed']).toBe(false)
		expect(server).toMatchObject({ ok: true, value: { replayed: true } })
		const read = await access.balance(harness.payload, buyer.account)
		expect(read).toMatchObject({ ok: true, value: { credits: 10 } })
	})

	it('should refuse an unknown account or offer', async () => {
		// Given: a funded account
		const { account } = await harness.person('offer-unknown')
		await grant(account, `offer-unknown:${account}`, { paid: 60 })
		// When: product code buys for no account, and an offer the catalog does not declare
		const noAccount = await access.buyOffer(harness.payload, {
			account: '999999',
			offer: 'day',
			key: 'k',
		})
		const noOffer = await access.buyOffer(harness.payload, { account, offer: 'year', key: 'k' })
		// Then: each fails with its code and nothing is spent
		expect(noAccount).toMatchObject({ ok: false, error: { code: 'NO_BILLING_ACCOUNT' } })
		expect(noOffer).toMatchObject({ ok: false, error: { code: 'UNKNOWN_OFFER' } })
		const read = await access.balance(harness.payload, account)
		expect(read).toMatchObject({ ok: true, value: { credits: 60 } })
	})
})

describe('createAccountAccess.payments', () => {
	it('should take an in-app payment the product verified, grant once and refund it', async () => {
		// Given: a buyer whose store receipt the product has verified
		const { account } = await harness.person('in-app')
		const before = Date.now()
		// When: product code records the payment, confirms it twice and then refunds it in full
		const created = await access.payments.create(harness.payload, {
			account,
			pack: 'coins',
			provider: 'app_store',
		})
		invariant(created.ok, 'The pack is priced in the primary currency.')
		const payment = created.value
		const receipt = { reference: payment.reference, provider: 'app_store', providerRef: 'tx-1' }
		const first = await access.payments.confirm(harness.payload, receipt)
		const second = await access.payments.confirm(harness.payload, receipt)
		const granted = await access.balance(harness.payload, account)
		const refunded = await access.payments.reverse(harness.payload, {
			reference: payment.reference,
			amount: payment.amount,
			cause: 'refund',
			eventId: 'store-refund-1',
		})
		const after = await access.balance(harness.payload, account)
		// Then: the quote can be paid for the catalog's 30 minutes, 120 coins came in once,
		// And the refund took them back
		expect(payment).toMatchObject({ provider: 'app_store', amount: 499, currency: 'usd' })
		const ttl = payment.quoteExpiresAt.getTime() - before
		expect(ttl).toBeGreaterThanOrEqual(30 * 60_000)
		expect(ttl).toBeLessThan(31 * 60_000)
		expect([first, second]).toStrictEqual([
			{ ok: true, value: 'confirmed' },
			{ ok: true, value: 'replayed' },
		])
		expect(granted).toMatchObject({ ok: true, value: { credits: 120 } })
		expect(refunded).toStrictEqual({ ok: true, value: 'reversed' })
		expect(after).toMatchObject({ ok: true, value: { credits: 0 } })
	})

	it('should convert with the rates it is given and refuse what it cannot quote', async () => {
		// Given: a buyer, a GHS rate and no source of rates for the second attempt
		const { account } = await harness.person('in-app-ghs')
		// When: product code quotes the chest in GHS with and without rates, an unknown pack,
		// And an account that does not exist
		const converted = await access.payments.create(harness.payload, {
			account,
			pack: 'chest',
			currency: 'ghs',
			provider: 'mobile_money',
			rates,
		})
		const noRate = await access.payments.create(harness.payload, {
			account,
			pack: 'chest',
			currency: 'ghs',
			provider: 'mobile_money',
		})
		const noPack = await access.payments.create(harness.payload, {
			account,
			pack: 'vault',
			provider: 'mobile_money',
		})
		const noAccount = await access.payments.create(harness.payload, {
			account: '999999',
			pack: 'chest',
			provider: 'mobile_money',
		})
		// Then: $19.99 at 15.5 rounds up to GH₵310, and each refusal names its cause
		expect(converted).toMatchObject({ ok: true, value: { amount: 31_000, rate: 15.5 } })
		expect([noRate, noPack, noAccount]).toMatchObject([
			{ ok: false, error: { code: 'RATE_UNAVAILABLE' } },
			{ ok: false, error: { code: 'UNKNOWN_PACK' } },
			{ ok: false, error: { code: 'NO_BILLING_ACCOUNT' } },
		])
	})

	// @lat: [[tests#Payment decisions#Wrong provider grants nothing]]
	it('should grant nothing when the provider that confirms is not the one recorded', async () => {
		// Given: a payment recorded for one provider
		const { account } = await harness.person('in-app-mismatch')
		const created = await access.payments.create(harness.payload, {
			account,
			pack: 'coins',
			provider: 'app_store',
		})
		invariant(created.ok, 'The pack is priced in the primary currency.')
		// When: another provider confirms it
		const confirmed = await access.payments.confirm(harness.payload, {
			reference: created.value.reference,
			provider: 'play_store',
		})
		// Then: it is refused as a mismatch and no credits arrive
		expect(confirmed).toMatchObject({ ok: false, error: { code: 'PAYMENT_MISMATCH' } })
		const read = await access.balance(harness.payload, account)
		expect(read).toMatchObject({ ok: true, value: { credits: 0 } })
	})
})
