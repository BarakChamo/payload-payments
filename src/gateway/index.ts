/**
 * @description Payment gateways: the contract a credit-pack payment provider implements with no
 * Payload code, and the helpers every adapter shares. The billing plugin is the one adapter that
 * runs the flow (checkout, notice, lookup, confirm or fail, reconcile) for any gateway passed in
 * its `payments` option. `./gateway/testing` has the contract suite every gateway must pass.
 *
 * @example
 * 	const paystack = defineGateway({ provider: 'paystack', currencies: ['ngn'], startCheckout, lookup,
 * 	readNotice, acknowledgement: () => new Response(null, { status: 200 }) })
 */

export { sells } from './contract.js'
export type {
	CheckoutRequest,
	GatewayError,
	Notice,
	NoticeError,
	NoticeHint,
	OutcomeSummary,
	PaymentGateway,
	PaymentKeys,
	PaymentOutcome,
	RefundRequest,
	StartedCheckout,
} from './contract.js'
export { defineGateway, gatewayError } from './define.js'
export { gatewayFetch, resultCodeReader } from './fetch.js'
export type { GatewayRequest, ResultCodes } from './fetch.js'
export { constantTimeEqual, hmac } from './signatures.js'
