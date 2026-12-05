/**
 * @description The dev app's payment gateway: the package's deterministic `testGateway`, named
 * `dev_pay`, kept on `globalThis` so hot reloads and every route share its checkouts. A dev-only
 * endpoint plays the customer paying, then delivers the signed notice as a real provider would.
 */

import type { Endpoint } from 'payload'
import { handleEndpoints } from 'payload'
import { testGateway } from 'payload-payments/gateway/testing'
import type { TestGateway } from 'payload-payments/gateway/testing'
import { z } from 'zod'

const STORE_KEY = Symbol.for('payload-payments.devPay')

const isDevPay = (value: unknown): value is TestGateway =>
	typeof value === 'object' && value !== null && 'checkoutOf' in value

/**
 * @description The process's dev gateway: the one on `globalThis` if a hot reload left it, else a
 * new one.
 */
const sharedDevPay = (): TestGateway => {
	const found: unknown = Reflect.get(globalThis, STORE_KEY)
	if (isDevPay(found)) {
		return found
	}
	const created = testGateway({
		provider: 'dev_pay',
		currencies: ['usd'],
		secret: process.env['DEV_PAY_SECRET'] ?? 'dev-pay-secret',
	})
	Reflect.set(globalThis, STORE_KEY, created)
	return created
}

/** @description The one dev gateway for this process. */
export const devPay: TestGateway = sharedDevPay()

/**
 * @description `POST /api/dev/pay/:reference`: marks the checkout paid at the dev gateway, then
 * posts its signed notice to billing's notice route. `?notify=0` pays without a notice, leaving
 * the payment for reconcile to find.
 */
export const devPayEndpoint: Endpoint = {
	method: 'post',
	path: '/dev/pay/:reference',
	handler: async (req) => {
		const reference = z.string().catch('').parse(req.routeParams?.['reference'])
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
