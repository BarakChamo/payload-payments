/**
 * @description Stripe as a credit-pack gateway on the plugin's test host, with signed events
 * delivered to billing's notice route and a fake Stripe transport answering lookups: a refund is
 * keyed by the refund (its created and updated events apply once), a lost dispute charges back into
 * debt, an inquiry closed in the merchant's favour releases the credits it froze, a dispute is
 * decided from Stripe's current answer so a late `created` event cannot reopen a won one, a dispute
 * or refund on a charge billing did not sell is logged for an operator, an early fraud warning
 * holds the pack it names (and one on a charge billing did not sell is only logged), a completed
 * Checkout session confirms its payment through a lookup in the quoted currency (also when Adaptive
 * Pricing showed the shopper another one) and by its price before tax, an expired one fails it,
 * refunds of a taxed pack return its share of the tax and reverse its pre-tax share (also when made
 * in the Dashboard or converted by Adaptive Pricing), and an unsigned event is refused. The Stripe
 * emulator has no refunds or disputes, so events are built here and signed with the webhook
 * secret.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import type { PaymentGateway } from '../gateway/index.js'
import { defineBilling, parseCreditPack, quotePack } from '../index.js'
import { membershipsOf } from '../plugin/accounts.js'
import type { Account } from '../plugin/accounts.js'
import { balanceOf } from '../plugin/balance.js'
import { testPayload, testUser } from '../plugin/credits-test-support.js'
import { debit } from '../plugin/ledger.js'
import { setPayment } from '../plugin/payment-records.js'
import { createPayment, paymentByReference, paymentOperations } from '../plugin/payments.js'
import { stripeBilling } from './index.js'
import { deliver as deliverTo, fake, post, posted, serve, settings } from './stripe-test-support.js'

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
let gateway: PaymentGateway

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
function disputeHolds(
	dispute: Readonly<Record<string, unknown>> & { readonly id: string },
	status: string,
) {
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
	gateway = stripe.payments
	payload = await testPayload(catalog, {
		payments: [stripe.payments],
		subscriptions: stripe.subscriptions,
		fraudWarnings: 'hold',
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

afterAll(async () => {
	await payload.destroy()
})

/**
 * @description Stripe for a pack paid through intent `intent` at Checkout: $10.00 plus `tax`, refunds
 * created as asked, and the refund requests it received.
 */
function taxedCharge(intent: string, tax: number) {
	serve({
		'GET /v1/checkout/sessions': (call) => ({
			object: 'list',
			data:
				call.body.get('payment_intent') === intent
					? [
							{
								id: `cs_${intent}`,
								object: 'checkout.session',
								amount_subtotal: 1000,
								amount_total: 1000 + tax,
							},
						]
					: [],
			has_more: false,
		}),
		'POST /v1/refunds': () => ({ id: `re_${crypto.randomUUID()}`, object: 'refund' }),
	})
	return () => posted().map((body) => Object.fromEntries(body))
}

describe('Stripe reversal webhooks', () => {
	// @lat: [[tests#Stripe#Stripe refund reversed once]]
	it('should reverse a refund once across its created, updated and redelivered events', async () => {
		// Given: a Stripe-paid pack of 100 credits, charged without tax
		const { account, reference } = await paidPack('refund', 'pi_refund')
		taxedCharge('pi_refund', 0)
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

	it("should release credits an inquiry froze when it closes in the merchant's favour", async () => {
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

	it("should keep credits released when a won dispute's created event arrives late", async () => {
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

	// @lat: [[tests#Stripe#Stripe event decided by lookup]]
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

/** @description Billing's refund request for part of a $10.00 pack. */
const refundOf = (reference: string, intent: string, amount: number, refunded: number) => ({
	reference,
	providerRef: intent,
	amount,
	refunded,
	currency: 'usd',
	idempotencyKey: `refund:${reference}:${String(refunded)}:${String(amount)}`,
})

describe('Stripe refunds of packs Stripe Tax added tax to', () => {
	it('should refund the whole charge, tax included, and reverse the whole pack', async () => {
		// Given: a pack paid at $10.80, $0.80 of it tax
		const { account, reference } = await paidPack('taxed-refund', 'pi_taxed_full')
		const requests = taxedCharge('pi_taxed_full', 80)
		// When: billing refunds the whole $10.00, and Stripe reports the $10.80 refund it made
		const asked = await gateway.refund?.(refundOf(reference, 'pi_taxed_full', 1000, 0))
		const status = await deliver('refund.created', {
			id: 're_taxed_full',
			object: 'refund',
			amount: 1080,
			currency: 'usd',
			payment_intent: 'pi_taxed_full',
			status: 'succeeded',
			metadata: { billingPayment: reference, billingRefund: '1000' },
		})
		// Then: Stripe was asked to refund what is left of the charge, and all 100 credits went
		expect([asked?.ok, status]).toStrictEqual([true, 200])
		const [request] = requests()
		expect(request).toMatchObject({
			payment_intent: 'pi_taxed_full',
			'metadata[billingRefund]': '1000',
		})
		expect(request?.['amount']).toBeUndefined()
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(0)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ refunded: 1000 })
	})

	it('should refund the tax share with each partial refund, adding up to the whole charge', async () => {
		// Given: a pack paid at $10.83, $0.83 of it tax
		const { reference } = await paidPack('taxed-parts', 'pi_taxed_parts')
		const requests = taxedCharge('pi_taxed_parts', 83)
		// When: billing refunds $3.33, another $3.33, then the $3.34 left
		await gateway.refund?.(refundOf(reference, 'pi_taxed_parts', 333, 0))
		await gateway.refund?.(refundOf(reference, 'pi_taxed_parts', 333, 333))
		await gateway.refund?.(refundOf(reference, 'pi_taxed_parts', 334, 666))
		// Then: Stripe refunds $3.61 and $3.60, each with its share of the tax, then all that is left
		expect(requests().map((request) => request['amount'])).toStrictEqual(['361', '360', undefined])
	})

	it('should reverse the pre-tax share of a refund made in the Dashboard', async () => {
		// Given: a pack paid at $10.80, $0.80 of it tax
		const { account, reference } = await paidPack('taxed-dashboard', 'pi_taxed_dashboard')
		taxedCharge('pi_taxed_dashboard', 80)
		// When: $5.40 is refunded in the Stripe Dashboard, outside billing
		const status = await deliver('refund.created', {
			id: 're_dashboard',
			object: 'refund',
			amount: 540,
			currency: 'usd',
			payment_intent: 'pi_taxed_dashboard',
			status: 'succeeded',
			metadata: {},
		})
		// Then: half the pack, $5.00 before tax, is reversed
		expect(status).toBe(200)
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(50)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ refunded: 500 })
	})

	it('should refund in the currency charged when Adaptive Pricing converted a taxed pack', async () => {
		// Given: a $10.00 pack charged at €9.94 (€9.20 plus tax) under Adaptive Pricing
		const { account, reference } = await paidPack('taxed-converted', 'pi_taxed_converted')
		serve({
			'GET /v1/checkout/sessions': () => ({
				object: 'list',
				data: [
					{
						id: 'cs_converted',
						object: 'checkout.session',
						amount_subtotal: 920,
						amount_total: 994,
						currency: 'eur',
						currency_conversion: {
							amount_subtotal: 1000,
							amount_total: 1080,
							fx_rate: '0.92',
							source_currency: 'usd',
						},
					},
				],
				has_more: false,
			}),
			'POST /v1/refunds': () => ({ id: 're_converted', object: 'refund' }),
		})
		// When: billing refunds $5.00, and €4.97 is refunded in the Dashboard
		await gateway.refund?.(refundOf(reference, 'pi_taxed_converted', 500, 0))
		const asked = posted().map((body) => Object.fromEntries(body))
		await deliver('refund.created', {
			id: 're_converted_dashboard',
			object: 'refund',
			amount: 497,
			currency: 'eur',
			payment_intent: 'pi_taxed_converted',
			status: 'succeeded',
			metadata: {},
		})
		// Then: Stripe was asked for €4.97, and the Dashboard's €4.97 reversed half the pack
		expect(asked.map((request) => request['amount'])).toStrictEqual(['497'])
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(50)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ refunded: 500 })
	})

	it('should refund the amount asked when the payment was not made at Checkout', async () => {
		// Given: a pack paid through a payment intent no Checkout session holds
		const { reference } = await paidPack('intent-only', 'pi_no_session')
		const requests = taxedCharge('pi_other', 80)
		// When: billing refunds $2.50 of it
		await gateway.refund?.(refundOf(reference, 'pi_no_session', 250, 0))
		// Then: Stripe is asked for $2.50, as there is no tax to add
		expect(requests().map((request) => request['amount'])).toStrictEqual(['250'])
	})
})

describe('Stripe webhook endpoint', () => {
	// @lat: [[tests#Stripe#Unsigned Stripe event refused]]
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
		// Given: a succeeded refund of a payment intent no credit-pack payment or Checkout session holds
		const info = vi.spyOn(payload.logger, 'info')
		taxedCharge('pi_pack', 0)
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

	it('should hold the pack an early fraud warning names until it is refunded', async () => {
		// Given: a paid pack, and a Radar early fraud warning on its payment intent
		const { account, reference } = await paidPack('warned', 'pi_risky')
		const warning = {
			id: 'issfr_1',
			object: 'radar.early_fraud_warning',
			charge: 'ch_risky',
			payment_intent: 'pi_risky',
			fraud_type: 'made_with_stolen_card',
			actionable: true,
		}
		// When: Stripe reports it, twice
		const status = await deliver('radar.early_fraud_warning.created', warning)
		await deliver('radar.early_fraud_warning.created', warning)
		// Then: the payment is held and its credits cannot be spent
		expect(status).toBe(200)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({ review: 'held' })
		await expect(spend(account, 1)).resolves.toMatchObject({
			ok: false,
			error: { code: 'INSUFFICIENT_CREDITS' },
		})
		// When: the held payment is refunded in full
		await paymentOperations(catalog).reverse(payload, {
			reference,
			amount: 1000,
			cause: 'refund',
			eventId: 're_risky',
		})
		// Then: the frozen credits are reversed without releasing it first
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({
			refunded: 1000,
		})
		const left = await balanceOf(payload, catalog, account.id)
		expect(left.purchased).toBe(0)
	})

	it('should only log an early fraud warning on a charge billing did not sell', async () => {
		// Given: a Radar early fraud warning on a payment intent no pack payment holds
		const warn = vi.spyOn(payload.logger, 'warn')
		// When: Stripe reports it
		const status = await deliver('radar.early_fraud_warning.created', {
			id: 'issfr_2',
			object: 'radar.early_fraud_warning',
			charge: 'ch_invoice',
			payment_intent: 'pi_invoice',
			fraud_type: 'made_with_stolen_card',
			actionable: true,
		})
		// Then: it is acknowledged and an operator is told which charge to review
		expect(status).toBe(200)
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				provider: 'stripe',
				warningRef: 'issfr_2',
				providerRef: 'pi_invoice',
				msg: 'An early fraud warning arrived for a payment billing did not sell; review the charge at the provider.',
			}),
		)
	})
})
