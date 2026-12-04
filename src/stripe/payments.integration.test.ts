/**
 * @description Stripe as a credit-pack gateway on the plugin's test host, with signed events
 * delivered to billing's notice route and a fake Stripe transport answering lookups: a refund is
 * keyed by the refund (its created and updated events apply once), a lost dispute charges back into
 * debt, an inquiry closed in the merchant's favour releases the credits it froze, a dispute is
 * decided from Stripe's current answer so a late `created` event cannot reopen a won one, a dispute or
 * refund on a charge billing did not sell and an early fraud warning are logged for an operator, a completed Checkout session confirms its payment through a lookup in the quoted currency
 * (also when Adaptive Pricing showed the shopper another one), an expired one fails it, and an
 * unsigned event is refused. The Stripe emulator has no refunds or disputes, so events are built
 * here and signed with the webhook secret.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { defineBilling, parseCreditPack, quotePack } from '../index.js'
import { membershipsOf } from '../plugin/accounts.js'
import type { Account } from '../plugin/accounts.js'
import { balanceOf } from '../plugin/balance.js'
import { testPayload, testUser } from '../plugin/credits-test-support.js'
import { debit } from '../plugin/ledger.js'
import { setPayment } from '../plugin/payment-records.js'
import { createPayment, paymentByReference, paymentOperations } from '../plugin/payments.js'
import { stripeBilling } from './index.js'
import { deliver as deliverTo, fake, post, serve, settings } from './stripe-test-support.js'

const catalog = defineBilling({
	id: 'reversals',
	accounts: ['personal'],
	currency: 'usd',
	integerCredits: true,
	meters: {},
	plans: { free: { label: 'Free', grants: { credits: 0 }, limits: {} } },
})
const boost = parseCreditPack(catalog, { key: 'boost', label: 'Boost', credits: 100, price: 1000 })

let payload: Payload

/** @description Signs an event as Stripe would and delivers it to the webhook endpoint. */
const deliver = async (type: string, object: Record<string, unknown>) =>
	deliverTo(payload, type, object)

/** @description A pending Stripe payment for a 100-credit pack at $10.00. */
async function pendingPack(name: string) {
	const user = await testUser(payload, name)
	const [account] = await membershipsOf(payload, catalog, user)
	invariant(account !== undefined, 'A new user has a personal account.')
	invariant(boost.ok, 'The test pack fits the catalog.')
	const quote = quotePack(catalog, { pack: boost.value, currency: 'usd' })
	invariant(quote.ok, 'The pack is priced in USD.')
	const payment = await createPayment(payload, {
		account,
		quote: quote.value,
		provider: 'stripe',
		quoteMinutes: catalog.quoteMinutes,
	})
	const checkoutRef = `cs_${payment.reference}`
	await setPayment(payload, payment, { checkoutRef })
	return { account, payment: { ...payment, checkoutRef } }
}

/** @description Stripe answers a lookup of the payment's Checkout session with `session`. */
function stripeHolds(session: Readonly<Record<string, unknown>> & { readonly id: string }) {
	serve({ [`GET /v1/checkout/sessions/${session.id}`]: () => session })
}

/** @description A confirmed Stripe payment for a 100-credit pack, paid through intent `intent`. */
async function paidPack(name: string, intent: string) {
	const { account, payment } = await pendingPack(name)
	await paymentOperations(catalog).confirm(payload, {
		reference: payment.reference,
		provider: 'stripe',
		providerRef: intent,
	})
	return { account, reference: payment.reference }
}

/** @description Stripe now holds the dispute in `status`; returns it as an event carries it. */
function disputeHolds(dispute: Readonly<Record<string, unknown>> & { readonly id: string }, status: string) {
	const current = { ...dispute, status }
	serve({ [`GET /v1/disputes/${dispute.id}`]: () => current })
	return current
}

async function spend(account: Account, credits: number) {
	return debit(payload, catalog, {
		account,
		credits,
		label: 'Item',
		key: `spend:${account.id}`,
		overageBilling: false,
	})
}

beforeAll(async () => {
	const stripe = stripeBilling(catalog, settings, fake)
	payload = await testPayload(catalog, {
		payments: [stripe.payments],
		subscriptions: stripe.subscriptions,
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

afterAll(async () => {
	await payload.destroy()
})

describe('Stripe reversal webhooks', () => {
	it('should reverse a refund once across its created, updated and redelivered events', async () => {
		// Given: a Stripe-paid pack of 100 credits
		const { account, reference } = await paidPack('refund', 'pi_refund')
		const refund = {
			id: 're_1',
			object: 'refund',
			amount: 250,
			currency: 'usd',
			payment_intent: 'pi_refund',
			status: 'succeeded',
		}
		// When: a quarter is refunded and Stripe sends created, updated and a redelivery
		const statuses = [
			await deliver('refund.created', refund),
			await deliver('refund.updated', refund),
			await deliver('refund.created', refund),
		]
		// Then: 25 credits are removed once and the payment records the refund
		expect(statuses).toStrictEqual([200, 200, 200])
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(75)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ refunded: 250 })
	})

	it('should ignore a refund that has not succeeded', async () => {
		// Given: a Stripe-paid pack
		const { account } = await paidPack('pending', 'pi_pending')
		// When: a pending refund is reported
		await deliver('refund.created', {
			id: 're_pending',
			object: 'refund',
			amount: 1000,
			payment_intent: 'pi_pending',
			status: 'pending',
		})
		// Then: nothing is reversed yet
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(100)
	})

	it('should freeze credits during a dispute and charge spent credits back into debt when lost', async () => {
		// Given: a Stripe-paid pack with 60 credits spent
		const { account, reference } = await paidPack('dispute', 'pi_dispute')
		await spend(account, 60)
		const dispute = { id: 'dp_1', object: 'dispute', payment_intent: 'pi_dispute', amount: 1000 }
		// When: a dispute opens
		await deliver('charge.dispute.created', disputeHolds(dispute, 'needs_response'))
		// Then: the 40 credits left cannot be spent
		const frozen = await balanceOf(payload, catalog, account.id)
		expect(frozen.purchased).toBe(0)
		// When: the dispute is lost
		await deliver('charge.dispute.closed', disputeHolds(dispute, 'lost'))
		// Then: the pack is reversed, the 60 spent become debt, and the payment shows the dispute
		const balance = await balanceOf(payload, catalog, account.id)
		expect([balance.purchased, balance.debt]).toStrictEqual([0, 60])
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({
			dispute: 'lost',
			refunded: 1000,
		})
	})

	it('should release credits an inquiry froze when it closes in the merchant\'s favour', async () => {
		// Given: a Stripe-paid pack with 60 credits spent, and a card-network inquiry against it
		const { account, reference } = await paidPack('inquiry', 'pi_inquiry')
		await spend(account, 60)
		const inquiry = { id: 'dp_2', object: 'dispute', payment_intent: 'pi_inquiry', amount: 1000 }
		await deliver('charge.dispute.created', disputeHolds(inquiry, 'warning_needs_response'))
		const frozen = await balanceOf(payload, catalog, account.id)
		expect(frozen.purchased).toBe(0)
		// When: the inquiry closes without becoming a chargeback
		const status = await deliver('charge.dispute.closed', disputeHolds(inquiry, 'warning_closed'))
		// Then: the 40 credits left can be spent again and nothing was charged back
		expect(status).toBe(200)
		const balance = await balanceOf(payload, catalog, account.id)
		expect([balance.purchased, balance.debt]).toStrictEqual([40, 0])
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({
			dispute: 'won',
			refunded: 0,
		})
	})

	it('should keep credits released when a won dispute\'s created event arrives late', async () => {
		// Given: a Stripe-paid pack with 60 credits spent, and a dispute Stripe already decided as won
		const { account, reference } = await paidPack('late', 'pi_late')
		await spend(account, 60)
		const dispute = { id: 'dp_3', object: 'dispute', payment_intent: 'pi_late', amount: 1000 }
		const opened = { ...dispute, status: 'needs_response' }
		await deliver('charge.dispute.closed', disputeHolds(dispute, 'won'))
		// When: the dispute's created event, carrying its first status, arrives after the closing one
		const status = await deliver('charge.dispute.created', opened)
		// Then: billing asked Stripe, found it won, and the 40 credits left stay spendable
		expect(status).toBe(200)
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(40)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ dispute: 'won' })
	})
})

/** @description A paid Checkout session for a payment, as Stripe reports it. */
function completedSession(reference: string, charged: Record<string, unknown>) {
	return {
		id: `cs_${reference}`,
		object: 'checkout.session',
		mode: 'payment',
		status: 'complete',
		payment_status: 'paid',
		payment_intent: `pi_${crypto.randomUUID()}`,
		metadata: { billingPayment: reference },
		currency_conversion: null,
		...charged,
	}
}

describe('Stripe Checkout sessions', () => {
	it('should confirm a session Adaptive Pricing showed in another currency by its source amount', async () => {
		// Given: a pending $10.00 pack
		const { account, payment } = await pendingPack('adaptive')
		// When: Stripe reports €9.20 charged, converted from $10.00
		const session = completedSession(payment.reference, {
			amount_total: 920,
			currency: 'eur',
			currency_conversion: {
				amount_total: 1000,
				amount_subtotal: 1000,
				fx_rate: '0.92',
				source_currency: 'usd',
			},
		})
		stripeHolds(session)
		const status = await deliver('checkout.session.completed', session)
		// Then: the lookup confirms the payment and its 100 credits are granted
		expect(status).toBe(200)
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(100)
	})

	it('should confirm a session that added tax on top by its pre-tax amount', async () => {
		// Given: a pending $10.00 pack
		const { account, payment } = await pendingPack('taxed')
		// When: Stripe reports $10.80 charged: the $10.00 subtotal plus $0.80 tax
		const session = completedSession(payment.reference, {
			amount_subtotal: 1000,
			amount_total: 1080,
			currency: 'usd',
			total_details: { amount_discount: 0, amount_shipping: 0, amount_tax: 80 },
		})
		stripeHolds(session)
		const status = await deliver('checkout.session.completed', session)
		// Then: the quote was paid, so the payment confirms and its 100 credits are granted
		expect(status).toBe(200)
		const balance = await balanceOf(payload, catalog, account.id)
		const record = await paymentByReference(payload, payment.reference)
		expect([balance.purchased, record?.status]).toStrictEqual([100, 'confirmed'])
	})

	it('should confirm a taxed session Adaptive Pricing converted by its source subtotal', async () => {
		// Given: a pending $10.00 pack
		const { account, payment } = await pendingPack('taxed-adaptive')
		// When: Stripe reports €9.94 charged, converted from $10.80: the $10.00 subtotal plus tax
		const session = completedSession(payment.reference, {
			amount_subtotal: 920,
			amount_total: 994,
			currency: 'eur',
			currency_conversion: {
				amount_subtotal: 1000,
				amount_total: 1080,
				fx_rate: '0.92',
				source_currency: 'usd',
			},
		})
		stripeHolds(session)
		await deliver('checkout.session.completed', session)
		// Then: the payment confirms on its pre-tax source amount
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(100)
	})

	it('should ignore a paid session that billing did not start', async () => {
		// Given: an account, and a paid session naming it and a pack but no payment record
		const { account, payment } = await pendingPack('foreign')
		const session = {
			...completedSession(payment.reference, { amount_total: 1000, currency: 'usd' }),
			metadata: { billingAccount: account.id, billingPack: 'boost' },
		}
		// When: Stripe delivers it
		const status = await deliver('checkout.session.completed', session)
		// Then: the webhook succeeds, nothing is written and the account's payment stays pending
		const rows = await payload.count({
			collection: 'billing-ledger',
			overrideAccess: true,
			where: { account: { equals: account.id } },
		})
		const record = await paymentByReference(payload, payment.reference)
		expect([status, rows.totalDocs, record?.status]).toStrictEqual([200, 0, 'pending'])
	})

	it('should grant nothing when a session charged another currency without conversion', async () => {
		// Given: a pending $10.00 pack
		const { account, payment } = await pendingPack('mismatch')
		// When: Stripe reports 1000 in EUR with no conversion recorded
		const session = completedSession(payment.reference, { amount_total: 1000, currency: 'eur' })
		stripeHolds(session)
		await deliver('checkout.session.completed', session)
		// Then: no credits are granted and the payment is closed for an operator to refund
		const balance = await balanceOf(payload, catalog, account.id)
		const record = await paymentByReference(payload, payment.reference)
		expect([balance.purchased, record?.status]).toStrictEqual([0, 'failed'])
	})

	it('should fail the payment when its Checkout session expired', async () => {
		// Given: a pending pack whose session Stripe expired
		const { payment } = await pendingPack('expired')
		const session = {
			...completedSession(payment.reference, {}),
			status: 'expired',
			payment_status: 'unpaid',
		}
		stripeHolds(session)
		// When: Stripe reports the expiry
		const status = await deliver('checkout.session.expired', session)
		// Then: the payment is failed
		const record = await paymentByReference(payload, payment.reference)
		expect([status, record?.status]).toStrictEqual([200, 'failed'])
	})

	it('should decide by the lookup, not the event: a session Stripe still holds open grants nothing', async () => {
		// Given: a pending pack, an event claiming it paid, and Stripe holding the session open
		const { account, payment } = await pendingPack('claimed')
		const claimed = completedSession(payment.reference, { amount_total: 1000, currency: 'usd' })
		stripeHolds({ ...claimed, status: 'open', payment_status: 'unpaid' })
		// When: the event arrives
		const status = await deliver('checkout.session.completed', claimed)
		// Then: it is acknowledged and nothing is granted
		const balance = await balanceOf(payload, catalog, account.id)
		expect([status, balance.purchased]).toStrictEqual([200, 0])
	})
})

describe('Stripe webhook endpoint', () => {
	it('should refuse an event without a valid signature', async () => {
		// Given: a forged refund
		const body = JSON.stringify({ type: 'refund.created', data: { object: {} } })
		// When: it reaches the webhook
		const status = await post(payload, body, 't=1,v1=forged')
		// Then: Stripe's signature check refuses it
		expect(status).toBe(400)
	})
})

describe('Stripe risk events billing has no payment for', () => {
	it('should log a dispute on a charge billing did not sell, such as a subscription invoice', async () => {
		// Given: a dispute on a payment intent no credit-pack payment holds
		const warn = vi.spyOn(payload.logger, 'warn')
		const dispute = { id: 'dp_sub', object: 'dispute', payment_intent: 'pi_invoice', amount: 500 }
		// When: Stripe reports it opened
		const status = await deliver('charge.dispute.created', disputeHolds(dispute, 'needs_response'))
		// Then: it is acknowledged, and an operator is told which dispute to resolve with Stripe
		expect(status).toBe(200)
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: 'stripe',
				disputeRef: 'dp_sub',
				providerRef: 'pi_invoice',
				msg: 'A dispute arrived for a payment billing did not sell; resolve it with the provider.',
			}),
		)
	})

	it('should log a refund of a charge billing did not sell', async () => {
		// Given: a succeeded refund of a payment intent no credit-pack payment holds
		const info = vi.spyOn(payload.logger, 'info')
		// When: Stripe reports it
		await deliver('refund.created', {
			id: 're_sub',
			object: 'refund',
			amount: 500,
			payment_intent: 'pi_invoice',
			status: 'succeeded',
		})
		// Then: it is noted with the refund and the payment it refunded
		expect(info).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: 'stripe',
				refundRef: 're_sub',
				providerRef: 'pi_invoice',
				msg: 'A refund arrived for a payment billing did not sell; nothing was reversed.',
			}),
		)
	})

	it('should log an early fraud warning with the charge it names', async () => {
		// Given: a Radar early fraud warning on a charge
		const warn = vi.spyOn(payload.logger, 'warn')
		// When: Stripe reports it
		const status = await deliver('radar.early_fraud_warning.created', {
			id: 'issfr_1',
			object: 'radar.early_fraud_warning',
			charge: 'ch_risky',
			payment_intent: 'pi_risky',
			fraud_type: 'made_with_stolen_card',
			actionable: true,
		})
		// Then: it is acknowledged, and an operator is told which charge to review
		expect(status).toBe(200)
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				warning: 'issfr_1',
				charge: 'ch_risky',
				fraudType: 'made_with_stolen_card',
				msg: 'Stripe raised an early fraud warning; review the charge and consider refunding it.',
			}),
		)
	})
})
