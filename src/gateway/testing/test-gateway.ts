/**
 * @description A deterministic payment gateway for tests: checkouts held in memory, HMAC-signed
 * notices, and controls for what the "provider" does next (pay, fail, answer a lookup with an
 * outage). It passes the gateway contract suite, so billing's flow can be proven against it
 * without a real provider.
 */

import { err, ok } from '@tenets/result'
import { z } from 'zod'

import type { PaymentGateway, PaymentOutcome, StartedCheckout } from '../contract.js'
import { defineGateway, gatewayError } from '../define.js'
import { constantTimeEqual, hmac } from '../signatures.js'

/** @description The header a test notice is signed in. */
export const TEST_SIGNATURE_HEADER = 'x-test-signature'

const noticeBody = z.discriminatedUnion('type', [
	z.object({ type: z.literal('payment'), reference: z.string() }),
	z.object({
		type: z.literal('refund'),
		providerRef: z.string(),
		refundRef: z.string(),
		amount: z.number(),
		succeeded: z.boolean(),
	}),
	z.object({
		type: z.literal('dispute'),
		providerRef: z.string(),
		disputeRef: z.string(),
		state: z.enum(['opened', 'won', 'lost']),
	}),
	z.object({ type: z.literal('fraudWarning'), providerRef: z.string(), warningRef: z.string() }),
])

/** @description A checkout as the test provider holds it. */
interface TestCheckout {
	readonly reference: string
	readonly checkoutRef: string
	readonly amount: number
	readonly currency: string
	status: PaymentOutcome['status']
	charged?: { readonly amount: number; readonly currency: string }
}

/** @description How a test gateway is set up. */
export interface TestGatewayOptions {
	readonly provider?: string
	readonly currencies?: readonly string[]
	readonly minimums?: Readonly<Record<string, number>>
	readonly expiry?: { readonly minMinutes: number; readonly maxMinutes: number }
	readonly secret?: string
}

/** @description The test gateway and its controls. */
export interface TestGateway {
	readonly gateway: PaymentGateway
	/** @description The provider takes the money, as quoted or as `charged` says. */
	readonly pay: (reference: string, charged?: { amount: number; currency: string }) => void
	readonly fail: (reference: string) => void
	/** @description The next lookup answers that the provider is unavailable. */
	readonly failNextLookup: () => void
	/** @description A signed notice of the given body. */
	readonly notice: (body: Readonly<Record<string, unknown>>) => { headers: Headers; body: string }
	/** @description A notice whose signature does not match. */
	readonly forged: (reference: string) => { headers: Headers; body: string }
	readonly checkoutOf: (reference: string) => TestCheckout | undefined
	readonly refunds: {
		readonly providerRef: string
		readonly amount: number
		readonly refunded: number
	}[]
}

/** @description The test provider's id for the money a checkout took. */
const providerRefOf = (reference: string) => `pi_${reference}`

/** @description A deterministic payment gateway for tests. */
export function testGateway(options: TestGatewayOptions = {}): TestGateway {
	const provider = options.provider ?? 'test_gateway'
	const secret = options.secret ?? 'test-gateway-secret'
	const checkouts = new Map<string, TestCheckout>()
	const refunds: { providerRef: string; amount: number; refunded: number }[] = []
	let outage = false

	const sign = (body: string) => hmac('sha256', secret, body)
	const signed = (body: string, signature = sign(body)) => ({
		headers: new Headers({
			[TEST_SIGNATURE_HEADER]: signature,
			'content-type': 'application/json',
		}),
		body,
	})

	function outcomeOf(checkout: TestCheckout): PaymentOutcome {
		const summary = { status: checkout.status }
		if (checkout.status !== 'paid') {
			return { status: checkout.status, reference: checkout.reference, summary }
		}
		const charged = checkout.charged ?? { amount: checkout.amount, currency: checkout.currency }
		return {
			status: 'paid',
			reference: checkout.reference,
			...charged,
			providerRef: providerRefOf(checkout.reference),
			summary,
		}
	}

	const gateway = defineGateway({
		provider,
		currencies: options.currencies ?? [],
		minimums: options.minimums,
		expiry: options.expiry,
		startCheckout: async (request) => {
			const checkoutRef = `chk_${request.reference}`
			checkouts.set(request.reference, {
				reference: request.reference,
				checkoutRef,
				amount: request.amount,
				currency: request.currency,
				status: 'open',
			})
			const started: StartedCheckout = {
				redirectUrl: `https://gateway.example/pay/${request.reference}`,
				checkoutRef,
			}
			return ok(started)
		},
		lookup: async (keys) => {
			if (outage) {
				outage = false
				return err(gatewayError(provider, 'PROVIDER_UNAVAILABLE', 'The test gateway is down.'))
			}
			const checkout = checkouts.get(keys.reference)
			return checkout === undefined
				? err(gatewayError(provider, 'NOT_FOUND', 'No such test checkout.'))
				: ok(outcomeOf(checkout))
		},
		readNotice: async (notice) => {
			const signature = notice.headers.get(TEST_SIGNATURE_HEADER) ?? ''
			if (!constantTimeEqual(signature, sign(notice.body))) {
				return err({ code: 'BAD_SIGNATURE' as const, message: 'The notice signature is invalid.' })
			}
			const parsed = noticeBody.safeParse(JSON.parse(notice.body))
			// Any other event, such as one for the subscription provider, is not about a payment.
			if (!parsed.success) {
				return ok({ kind: 'unrelated' as const })
			}
			const body = parsed.data
			if (body.type === 'payment') {
				return ok({ kind: 'payment' as const, reference: body.reference })
			}
			if (body.type === 'refund') {
				const { type: _type, ...refund } = body
				return ok({ kind: 'refund' as const, ...refund })
			}
			if (body.type === 'fraudWarning') {
				const { type: _type, ...warning } = body
				return ok({ kind: 'fraudWarning' as const, ...warning })
			}
			const { type: _type, ...dispute } = body
			return ok({ kind: 'dispute' as const, ...dispute })
		},
		acknowledgement: () => Response.json({ received: true }),
		refund: async (request) => {
			refunds.push({
				providerRef: request.providerRef,
				amount: request.amount,
				refunded: request.refunded,
			})
			return ok(undefined)
		},
	})

	function change(
		reference: string,
		status: PaymentOutcome['status'],
		charged?: TestCheckout['charged'],
	) {
		const checkout = checkouts.get(reference)
		if (checkout !== undefined) {
			checkout.status = status
			if (charged !== undefined) {
				checkout.charged = charged
			}
		}
	}

	return {
		gateway,
		pay: (reference, charged) => {
			change(reference, 'paid', charged)
		},
		fail: (reference) => {
			change(reference, 'failed')
		},
		failNextLookup: () => {
			outage = true
		},
		notice: (body) => signed(JSON.stringify(body)),
		forged: (reference) => signed(JSON.stringify({ type: 'payment', reference }), 'forged'),
		checkoutOf: (reference) => checkouts.get(reference),
		refunds,
	}
}
