/**
 * @description Stripe's credit-pack gateway meets the payment gateway contract, against a fake
 * Stripe transport standing in for recorded answers.
 */

import { describeGatewayContract } from '../gateway/testing/index.js'
import { stripeBilling } from './index.js'
import { catalog, fake, serve, settings, signedEvent } from './stripe-test-support.js'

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
		payment_intent: 'pi_contract',
		metadata: { billingPayment: reference },
	}
}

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
		checkout: {
			reference,
			amount: 500,
			currency: 'usd',
			description: 'Coins',
			customer: { id: '1', name: 'Ada', reference: 'cus_contract' },
			returnUrl: 'https://app.example/?billing=open',
			noticeUrl: 'https://app.example/api/billing/providers/stripe/webhook',
		},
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
