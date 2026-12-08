/** @description The deterministic test gateway meets the gateway contract it stands in for. */

import { describeGatewayContract } from './contract-suite.js'
import { testGateway } from './test-gateway.js'

// @lat: [[tests#Gateway contract#Test gateway meets the contract]]
describeGatewayContract('the test gateway', () => {
	const test = testGateway({ currencies: ['ngn', 'usd'] })
	return {
		gateway: test.gateway,
		checkout: {
			reference: '0123456789abcdef0123456789abcdef',
			amount: 500,
			currency: 'usd',
			description: 'Coins',
			customer: { id: '1', name: 'Ada' },
			returnUrl: 'https://app.example/?billing=open',
			noticeUrl: 'https://app.example/api/billing/providers/test_gateway/webhook',
		},
		arrange: {
			open: () => null,
			paid: (reference) => {
				test.pay(reference)
			},
			failed: (reference) => {
				test.fail(reference)
			},
		},
		notices: {
			payment: (reference) => test.notice({ type: 'payment', reference }),
			forged: (reference) => test.forged(reference),
			unrelated: () => test.notice({ type: 'other' }),
		},
		unsupportedCurrency: 'ghs',
	}
})
