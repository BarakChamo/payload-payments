/**
 * @description Stripe's credit-pack gateway meets the payment gateway contract, against a fake
 * Stripe transport standing in for recorded answers: it states pack quotes before tax and has
 * Stripe Tax add tax only when asked, reads every Stripe dispute status as the dispute state
 * billing applies, and has a refund made outside billing redelivered when Stripe cannot be asked
 * about it.
 */

import { describe, expect, it } from 'vitest'

import { describeGatewayContract } from '../gateway/testing/index.js'
import { stripeBilling } from './index.js'
import { catalog, fake, lastPosted, serve, settings, signedEvent } from './stripe-test-support.js'

const reference = '0123456789abcdef0123456789abcdef'

/** @description A Checkout session for the payment in a state Stripe reports. */
function session(state: 'open' | 'paid' | 'failed') {
	return {
		id: 'cs_contract',
		object: 'checkout.session',
		mode: 'payment',
		status: { open: 'open', paid: 'complete', failed: 'expired' }[state],
		payment_status: state === 'paid' ? 'paid' : 'unpaid',
		amount_total: 500,
		currency: 'usd',
		payment_intent: {
			id: 'pi_contract',
			object: 'payment_intent',
			status: state === 'paid' ? 'succeeded' : 'requires_payment_method',
			latest_charge:
				state === 'paid' ? { id: 'ch_contract', object: 'charge', created: 1_700_000_000 } : null,
		},
		metadata: { billingPayment: reference },
	}
}

/** @description A checkout billing asks Stripe to open for a $5.00 pack. */
const packCheckout = {
	reference,
	amount: 500,
	currency: 'usd',
	description: 'Coins',
	customer: { id: '1', name: 'Ada', reference: 'cus_contract' },
	returnUrl: 'https://app.example/?billing=open',
	noticeUrl: 'https://app.example/api/billing/providers/stripe/webhook',
}

// @lat: [[tests#Gateway contract#Stripe gateway meets the contract]]
describeGatewayContract('Stripe', () => {
	const state = { now: session('open') }
	serve({
		'POST /v1/checkout/sessions': () => ({
			id: 'cs_contract',
			url: 'https://checkout.stripe.com/c/pay/cs_contract',
		}),
		'GET /v1/checkout/sessions/cs_contract': () => state.now,
	})
	const arrange = (next: 'open' | 'paid' | 'failed') => () => {
		state.now = session(next)
	}
	return {
		gateway: stripeBilling(catalog, settings, fake).payments,
		checkout: packCheckout,
		arrange: { open: arrange('open'), paid: arrange('paid'), failed: arrange('failed') },
		notices: {
			payment: () => signedEvent('checkout.session.completed', session('paid')),
			forged: () => {
				const genuine = signedEvent('checkout.session.completed', session('paid'))
				return { headers: new Headers({ 'stripe-signature': 't=1,v1=forged' }), body: genuine.body }
			},
			unrelated: () => signedEvent('customer.created', { id: 'cus_other', object: 'customer' }),
		},
	}
})

describe('Stripe payments.startCheckout', () => {
	it('should state the quote as a price before tax, and collect no tax unless asked', async () => {
		// Given: Stripe's Checkout, and a gateway built without automatic tax
		serve({
			'POST /v1/checkout/sessions': () => ({
				id: 'cs_tax',
				url: 'https://checkout.stripe.com/c/pay/cs_tax',
			}),
		})
		const gateway = stripeBilling(catalog, settings, fake).payments
		// When: billing opens a pack checkout
		await gateway.startCheckout(packCheckout)
		// Then: the line item is tax-exclusive, and Checkout calculates no tax
		const posted = lastPosted()
		expect(posted).toMatchObject({
			'line_items[0][price_data][unit_amount]': '500',
			'line_items[0][price_data][tax_behavior]': 'exclusive',
		})
		expect(posted['automatic_tax[enabled]']).toBeUndefined()
	})

	it('should have Stripe Tax add tax on top and keep the address it collects, when asked', async () => {
		// Given: Stripe's Checkout, and a gateway built with automatic tax
		serve({
			'POST /v1/checkout/sessions': () => ({
				id: 'cs_tax',
				url: 'https://checkout.stripe.com/c/pay/cs_tax',
			}),
		})
		const gateway = stripeBilling(catalog, { ...settings, automaticTax: true }, fake).payments
		// When: billing opens a pack checkout
		await gateway.startCheckout(packCheckout)
		// Then: Checkout calculates tax on the tax-exclusive quote and saves the buyer's address to
		// the customer
		expect(lastPosted()).toMatchObject({
			'line_items[0][price_data][tax_behavior]': 'exclusive',
			'automatic_tax[enabled]': 'true',
			'customer_update[address]': 'auto',
		})
	})
})

const dispute = (status: string) => ({
	id: 'dp_status',
	object: 'dispute',
	payment_intent: 'pi_disputed',
	amount: 500,
	status,
})

const refund = (status: string) => ({
	id: 're_lookup',
	object: 'refund',
	amount: 540,
	payment_intent: 'pi_refunded',
	status,
	metadata: {},
})

describe('Stripe payments.readNotice', () => {
	const gateway = stripeBilling(catalog, settings, fake).payments

	it.each([
		['charge.dispute.created', 'needs_response', 'opened'],
		['charge.dispute.created', 'warning_needs_response', 'opened'],
		['charge.dispute.closed', 'won', 'won'],
		['charge.dispute.closed', 'warning_closed', 'won'],
		['charge.dispute.closed', 'prevented', 'won'],
		['charge.dispute.closed', 'lost', 'lost'],
		['charge.dispute.closed', 'a_future_status', null],
	])('should read a %s event with status %s as %s', async (type, status, state) => {
		// Given: a signed dispute event in the status Stripe reports, and holds
		serve({ 'GET /v1/disputes/dp_status': () => dispute(status) })
		const notice = signedEvent(type, dispute(status))
		// When: the gateway reads it
		const read = await gateway.readNotice(notice)
		// Then: billing applies the matching dispute state; an inquiry closed in the merchant's
		// favour releases the payment like a won dispute, and an unknown status changes nothing
		expect(read).toStrictEqual({
			ok: true,
			value: { kind: 'dispute', providerRef: 'pi_disputed', disputeRef: 'dp_status', state },
		})
	})

	it('should read a dispute event as the state Stripe holds now, not the one the event carries', async () => {
		// Given: a created event still carrying `needs_response`, for a dispute Stripe has since lost
		serve({ 'GET /v1/disputes/dp_status': () => dispute('lost') })
		const notice = signedEvent('charge.dispute.created', dispute('needs_response'))
		// When: the gateway reads it
		const read = await gateway.readNotice(notice)
		// Then: billing applies the dispute's current state
		expect(read).toMatchObject({ ok: true, value: { kind: 'dispute', state: 'lost' } })
	})

	it('should read an early fraud warning as a hint naming its payment intent', async () => {
		// Given: a signed early fraud warning event for a payment intent
		const warning = {
			id: 'issfr_hint',
			object: 'radar.early_fraud_warning',
			charge: 'ch_risky',
			payment_intent: 'pi_risky',
			fraud_type: 'made_with_stolen_card',
		}
		// When: the gateway reads it
		const read = await gateway.readNotice(signedEvent('radar.early_fraud_warning.created', warning))
		// Then: billing gets the payment intent and the warning's id
		expect(read).toStrictEqual({
			ok: true,
			value: { kind: 'fraudWarning', providerRef: 'pi_risky', warningRef: 'issfr_hint' },
		})
	})

	it('should leave an early fraud warning without a payment intent unrelated', async () => {
		// Given: a warning on a charge with no payment intent
		const warning = { id: 'issfr_none', object: 'radar.early_fraud_warning', charge: 'ch_old' }
		// When: the gateway reads it
		const read = await gateway.readNotice(signedEvent('radar.early_fraud_warning.created', warning))
		// Then: nothing can be matched to a payment
		expect(read).toStrictEqual({ ok: true, value: { kind: 'unrelated' } })
	})

	it('should answer a refund made outside billing as unreadable when Stripe cannot be asked', async () => {
		// Given: a succeeded refund billing did not ask for, and Stripe answering the session lookup
		// with an error
		serve({})
		// When: the gateway reads it
		const read = await gateway.readNotice(signedEvent('refund.created', refund('succeeded')))
		// Then: it fails as malformed, so Stripe delivers it again rather than billing guessing
		expect(read).toMatchObject({ ok: false, error: { code: 'MALFORMED' } })
	})

	it('should read a refund that has not succeeded without asking Stripe', async () => {
		// Given: a pending refund, and a Stripe that would refuse any lookup
		serve({})
		// When: the gateway reads it
		const read = await gateway.readNotice(signedEvent('refund.created', refund('pending')))
		// Then: billing gets it as it came, to ignore until it succeeds
		expect(read).toStrictEqual({
			ok: true,
			value: {
				kind: 'refund',
				providerRef: 'pi_refunded',
				refundRef: 're_lookup',
				amount: 540,
				succeeded: false,
			},
		})
	})

	it('should answer a dispute event as unreadable when Stripe cannot be asked, so it is delivered again', async () => {
		// Given: a dispute event, and Stripe answering the dispute lookup with an error
		serve({})
		const notice = signedEvent('charge.dispute.created', dispute('needs_response'))
		// When: the gateway reads it
		const read = await gateway.readNotice(notice)
		// Then: it fails as malformed, which billing answers with a 400 Stripe redelivers
		expect(read).toMatchObject({ ok: false, error: { code: 'MALFORMED' } })
	})
})
