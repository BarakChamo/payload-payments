/**
 * @description The dev app's payment gateway: the package's deterministic `testGateway`, named
 * `dev_pay`, kept on `globalThis` so hot reloads and every route share its checkouts. A dev-only
 * endpoint plays the customer paying, then delivers the signed notice as a real provider would.
 */

import type { Endpoint } from 'payload'
import { handleEndpoints } from 'payload'
import { testGateway } from 'payload-payments/gateway/testing'
import type { TestGateway } from 'payload-payments/gateway/testing'

const store = globalThis as typeof globalThis & { __payloadPaymentsDevPay?: TestGateway }

/** @description The one dev gateway for this process. */
export const devPay: TestGateway = (store.__payloadPaymentsDevPay ??= testGateway({
	provider: 'dev_pay',
	currencies: ['usd'],
	secret: process.env['DEV_PAY_SECRET'] ?? 'dev-pay-secret',
}))

/**
 * @description `POST /api/dev/pay/:reference`: marks the checkout paid at the dev gateway, then
 * posts its signed notice to billing's notice route. `?notify=0` pays without a notice, leaving
 * the payment for reconcile to find.
 */
export const devPayEndpoint: Endpoint = {
	method: 'post',
	path: '/dev/pay/:reference',
	handler: async (req) => {
		const reference = String(req.routeParams?.['reference'] ?? '')
		if (devPay.checkoutOf(reference) === undefined) {
			return Response.json({ error: 'No dev checkout has that reference.' }, { status: 404 })
		}
		devPay.pay(reference)
		if (new URL(req.url ?? 'http://localhost').searchParams.get('notify') === '0') {
			return Response.json({ paid: true, notified: false })
		}
		const notice = devPay.notice({ type: 'payment', reference })
		const response = await handleEndpoints({
			config: req.payload.config,
			request: new Request(
				new URL(`${req.payload.config.routes.api}/billing/providers/dev_pay/webhook`, req.url),
				{
					method: 'POST',
					headers: notice.headers,
					body: notice.body,
				},
			),
		})
		return Response.json({ paid: true, notified: response.ok })
	},
}
