/**
 * @description When a Stripe payment was made decides whether it is granted, not when billing
 * settles it: a pack paid on time is granted after an outage or once a delayed debit clears, one
 * charged long after its quote closed is refused, and a paid session without its charge is
 * retried.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { PaymentGateway } from '../gateway/index.js'
import { balanceOf } from '../plugin/balance.js'
import { reconcile } from '../plugin/gateways.js'
import { paymentByReference } from '../plugin/payments.js'
import type { PaymentRecord } from '../plugin/payments.js'
import { closeTestPayload, testPayload } from '../plugin/test-boot.js'
import { stripeBilling } from './index.js'
import {
	catalog,
	completedSession,
	deliver as deliverTo,
	fake,
	pendingPackOn,
	serve,
	settings,
} from './stripe-test-support.js'

let payload: Payload
let gateway: PaymentGateway

beforeAll(async () => {
	gateway = stripeBilling(catalog, settings, fake).payments
	payload = await testPayload(catalog, { payments: [gateway] })
})

afterAll(async () => {
	await closeTestPayload(payload)
})

const deliver = async (type: string, object: Record<string, unknown>) =>
	deliverTo(payload, type, object)
const pendingPack = async (name: string) => pendingPackOn(payload, catalog, name)

/** @description Stripe answers a lookup of the payment's Checkout session with `session`. */
function stripeHolds(session: Readonly<Record<string, unknown>> & { readonly id: string }) {
	serve({ [`GET /v1/checkout/sessions/${session.id}`]: () => session })
}

const HOUR = 3_600_000
const hoursAgo = (hours: number) => new Date(Date.now() - hours * HOUR)

/** @description What a session charged when it matches the $10.00 quote. */
const onQuote = { amount_total: 1000, currency: 'usd' }

/** @description Makes a payment's quote close `hours` ago. */
const closeQuote = async (payment: Pick<PaymentRecord, 'reference'>, hours: number) =>
	payload.update({
		collection: 'billing-payments',
		data: { quoteExpiresAt: hoursAgo(hours).toISOString() },
		overrideAccess: true,
		where: { reference: { equals: payment.reference } },
	})

describe('when a Stripe payment was made', () => {
	// @lat: [[tests#Stripe#Payment made on time and settled late]]
	it('should grant once when a payment made on time settles hours after its quote closed', async () => {
		// Given: a pack paid before its quote closed, two hours ago, while billing was down
		const { account, payment } = await pendingPack('outage')
		await closeQuote(payment, 2)
		const session = completedSession(payment.reference, onQuote, hoursAgo(3))
		stripeHolds(session)
		// When: reconcile settles it, and Stripe's retried event arrives afterwards
		const now = new Date(Date.now() + HOUR)
		const report = await reconcile(payload, catalog, [gateway], { batch: 25, now })
		const status = await deliver('checkout.session.completed', session)
		// Then: its credits are granted once
		const balance = await balanceOf(payload, catalog, account.id)
		const record = await paymentByReference(payload, payment.reference)
		expect([report.confirmed, status, balance.purchased, record?.status]).toStrictEqual([
			1,
			200,
			100,
			'confirmed',
		])
	})

	// @lat: [[tests#Stripe#Delayed debit clears after billing failed it]]
	it('should grant a delayed debit started on time that clears after billing failed it', async () => {
		// Given: a debit started before the quote closed, failed by billing while it was clearing
		const { account, payment } = await pendingPack('debit')
		await closeQuote(payment, 2)
		const session = completedSession(payment.reference, onQuote, hoursAgo(3))
		stripeHolds({ ...session, payment_status: 'unpaid', payment_intent: 'pi_clearing' })
		await deliver('checkout.session.completed', session)
		const clearing = await paymentByReference(payload, payment.reference)
		// When: the debit succeeds
		stripeHolds(session)
		await deliver('checkout.session.async_payment_succeeded', session)
		// Then: the payment is confirmed and its credits are granted
		const balance = await balanceOf(payload, catalog, account.id)
		const record = await paymentByReference(payload, payment.reference)
		expect([clearing?.status, record?.status, balance.purchased]).toStrictEqual([
			'failed',
			'confirmed',
			100,
		])
	})

	it('should grant nothing for a charge made long after the quote closed', async () => {
		// Given: a quote that closed three hours ago, and a charge made just now
		const { account, payment } = await pendingPack('late')
		await closeQuote(payment, 3)
		const session = completedSession(payment.reference, onQuote)
		stripeHolds(session)
		// When: Stripe reports it
		await deliver('checkout.session.completed', session)
		// Then: nothing is granted and the payment is closed for an operator to refund
		const balance = await balanceOf(payload, catalog, account.id)
		const record = await paymentByReference(payload, payment.reference)
		expect([balance.purchased, record?.status]).toStrictEqual([0, 'failed'])
	})

	// @lat: [[tests#Stripe#Paid session without its charge]]
	it('should ask Stripe to retry when a paid session comes without its charge', async () => {
		// Given: a paid session whose intent Stripe did not expand
		const { payment } = await pendingPack('chargeless')
		const session = {
			...completedSession(payment.reference, onQuote),
			payment_intent: 'pi_unexpanded',
		}
		stripeHolds(session)
		// When: Stripe reports it
		const status = await deliver('checkout.session.completed', session)
		// Then: the event is refused for redelivery and the payment stays pending
		const record = await paymentByReference(payload, payment.reference)
		expect([status, record?.status]).toStrictEqual([503, 'pending'])
	})
})
