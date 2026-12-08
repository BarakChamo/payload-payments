/**
 * @description Acme Pay against the gateway contract every adapter passes: starting checkouts and
 * the refusals billing applies first, each lookup outcome, a lookup about another payment refused,
 * genuine, forged and unrelated notices. It runs over the fake Acme API, with no Payload.
 */

import { describeGatewayContract } from 'payload-payments/gateway/testing'

import { acmeNotice, fakeAcme } from './fake-acme.js'
import { acmePay } from './src/acme-pay.js'

// @lat: [[tests#Gateway contract#Example gateway meets the contract]]
describeGatewayContract('Acme Pay', () => {
	const acme = fakeAcme()
	const secretKey = 'sk_acme_test'
	return {
		gateway: acmePay({ secretKey, fetch: acme.respond }),
		checkout: {
			reference: '0123456789abcdef0123456789abcdef',
			amount: 750_000,
			currency: 'ngn',
			description: '100 coins',
			customer: { id: '7', name: 'Chinua' },
			returnUrl: 'https://app.example/?billing=coins',
			noticeUrl: 'https://app.example/api/billing/providers/acme_pay/webhook',
		},
		arrange: { open: acme.open, paid: acme.paid, failed: acme.failed },
		notices: {
			payment: (reference) => acmeNotice('charge.success', reference, secretKey),
			forged: (reference) => acmeNotice('charge.success', reference, 'not-the-key'),
			unrelated: () => acmeNotice('transfer.success', 'none', secretKey),
		},
		unsupportedCurrency: 'usd',
	}
})
