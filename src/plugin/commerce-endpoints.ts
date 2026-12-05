/**
 * @description Billing's commerce endpoints: credit-pack checkout through any configured payment
 * gateway and currency, offers bought with credits, payments staff record by hand, and staff
 * refunds. Each gateway's notices and reconcile are in `gateway-endpoints.ts`.
 */

import { createHash } from 'node:crypto'

import type { Endpoint, Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

import { sells } from '../gateway/index.js'
import type { PaymentGateway } from '../gateway/index.js'
import {
	checkoutRequestSchema,
	checkoutResponseSchema,
	offerPurchaseRequestSchema,
	offerPurchaseResponseSchema,
	refundRequestSchema,
	refundResponseSchema,
} from '../http.js'
import type { Quote } from '../index.js'
import { accountById } from './accounts.js'
import type { Account } from './accounts.js'
import {
	RESERVED_KEYS,
	bodyOf,
	fail,
	managedAccount,
	privilegedRefusal,
} from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { APPEND_ATTEMPTS, busy } from './entries.js'
import { gatewayEndpoints } from './gateway-endpoints.js'
import { startGatewayCheckout } from './gateways.js'
import { purchaseOffer } from './offers.js'
import { createPayment, paymentByReference, paymentOperations } from './payments.js'
import type { PaymentRecord } from './payments.js'
import { quoteIn } from './rates.js'
import { reviewEndpoints } from './review-endpoints.js'
import { isTransientConflict, retryTransient } from './write-conflicts.js'

/** @description The payment kind for money staff record by hand; it has no gateway. */
const MANUAL = 'manual'

const manualPaymentSchema = checkoutRequestSchema
	.pick({ accountId: true, pack: true, currency: true })
	.extend({
		providerRef: z.string().min(1).max(200).optional(),
		key: z.string().min(1).max(200),
	})

/** @description The reference a manual payment's key names: 32 hex characters, like any reference. */
const manualReference = (key: string) =>
	createHash('sha256').update(`manual:${key}`).digest('hex').slice(0, 32)

/** @description What recording a keyed manual payment came to. */
type ManualRecording =
	| { readonly payment: PaymentRecord; readonly replayed: boolean }
	| 'KEY_CONFLICT'
	| 'BILLING_BUSY'

/**
 * @description The manual payment a key names, recorded now unless it exists. A concurrent request
 * with the same key loses the reference's unique index and finds the winner's payment; on MongoDB
 * it may first meet the winner's uncommitted write as a write conflict, and tries again.
 */
async function manualPayment(
	payload: Payload,
	input: {
		readonly account: Account
		readonly quote: Quote
		readonly quoteMinutes: number
		readonly reference: string
	},
): Promise<ManualRecording> {
	const replay = (payment: PaymentRecord): ManualRecording =>
		payment.provider === MANUAL &&
		payment.account === input.account.id &&
		payment.pack === input.quote.pack &&
		payment.currency === input.quote.currency
			? { payment, replayed: true }
			: 'KEY_CONFLICT'
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const existing = await paymentByReference(payload, input.reference)
		if (existing !== undefined) {
			return replay(existing)
		}
		try {
			const payment = await createPayment(payload, { ...input, provider: MANUAL })
			return { payment, replayed: false }
		} catch (error) {
			if (!isTransientConflict(error)) {
				const raced = await paymentByReference(payload, input.reference)
				if (raced === undefined) {
					throw error
				}
				return replay(raced)
			}
		}
	}
	return 'BILLING_BUSY'
}

const refundRoute = z.object({ reference: z.string().min(1) })

/** @description The gateway named, or the first that charges in the currency. */
function chosenGateway(
	gateways: readonly PaymentGateway[],
	currency: string,
	named: string | undefined,
): PaymentGateway | undefined {
	const candidates = gateways.filter((gateway) => sells(gateway, currency))
	return named === undefined
		? candidates[0]
		: candidates.find((gateway) => gateway.provider === named)
}

/**
 * @description Where a gateway posts notices: its route under this API, on the calling origin. The
 * API's own path comes from the request, since the host decides where Payload is mounted.
 */
function noticeUrl(request: PayloadRequest, origin: string, basePath: string, provider: string) {
	const suffix = `${basePath}/credit-packs/checkout`
	const path = URL.canParse(request.url ?? '') ? new URL(request.url ?? '').pathname : ''
	const api = path.endsWith(suffix) ? path.slice(0, -suffix.length) : '/api'
	return `${origin}${api}${basePath}/providers/${provider}/webhook`
}

async function checkout(input: BillingEndpointInput, request: PayloadRequest) {
	const body = checkoutRequestSchema.safeParse(await bodyOf(request))
	if (!body.success) {
		return fail(400, 'INVALID_REQUEST', 'An account and a credit pack are required.')
	}
	const currency = body.data.currency ?? input.catalog.currency
	if (input.gateways.length === 0) {
		return fail(409, 'BILLING_DISABLED', 'Payments are not configured.')
	}
	const gateway = chosenGateway(input.gateways, currency, body.data.provider)
	if (gateway === undefined) {
		return fail(400, 'UNSUPPORTED_PROVIDER', 'No payment provider accepts that currency.')
	}
	const actor = await managedAccount(input, request, body.data.accountId, 'buy credits')
	if ('refusal' in actor) {
		return actor.refusal
	}
	const quote = await quoteIn(request.payload, input.catalog, input.rates, {
		pack: body.data.pack,
		currency,
	})
	if (!quote.ok) {
		return fail(
			quote.error.code === 'RATE_UNAVAILABLE' ? 503 : 400,
			quote.error.code,
			quote.error.message,
		)
	}
	const payment = await createPayment(request.payload, {
		account: actor.account,
		quote: quote.value,
		provider: gateway.provider,
		quoteMinutes: input.catalog.quoteMinutes,
	})
	const started = await startGatewayCheckout(request.payload, gateway, {
		payment,
		account: actor.account,
		returnUrl: `${actor.origin}/?billing=${encodeURIComponent(body.data.pack)}`,
		noticeUrl: noticeUrl(request, actor.origin, input.basePath, gateway.provider),
	})
	if (!started.ok) {
		request.payload.logger.warn({
			code: started.error.code,
			provider: gateway.provider,
			msg: 'Checkout not started',
		})
		await paymentOperations(input.catalog).fail(request.payload, payment.reference)
		return fail(502, started.error.code, started.error.message)
	}
	return Response.json(checkoutResponseSchema.parse(started.value))
}

async function buyOffer(input: BillingEndpointInput, request: PayloadRequest) {
	const body = offerPurchaseRequestSchema.safeParse(await bodyOf(request))
	if (!body.success || RESERVED_KEYS.test(body.data.key)) {
		return fail(400, 'INVALID_REQUEST', 'An account, an offer and a key are required.')
	}
	const actor = await managedAccount(input, request, body.data.accountId, 'buy access')
	if ('refusal' in actor) {
		return actor.refusal
	}
	const bought = await purchaseOffer(request.payload, input.catalog, {
		account: actor.account,
		offer: body.data.offer,
		key: `${actor.account.id}:${body.data.key}`,
	})
	if (!bought.ok) {
		const statuses = {
			INSUFFICIENT_CREDITS: 402,
			UNKNOWN_OFFER: 400,
			OFFER_UNAVAILABLE: 403,
			KEY_CONFLICT: 409,
			BILLING_BUSY: 503,
		}
		return Response.json({ error: bought.error }, { status: statuses[bought.error.code] })
	}
	return Response.json(
		offerPurchaseResponseSchema.parse({
			...bought.value,
			grant: {
				plan: bought.value.grant.plan,
				expiresAt: bought.value.grant.expiresAt.toISOString(),
			},
		}),
	)
}

/** @description Staff record a payment taken outside the app; its credits are granted at once. */
async function recordManualPayment(input: BillingEndpointInput, request: PayloadRequest) {
	const refused = await privilegedRefusal(
		input,
		request,
		input.access.payments,
		'Only staff record payments.',
	)
	if (refused !== undefined) {
		return refused
	}
	const body = manualPaymentSchema.safeParse(await bodyOf(request))
	if (!body.success) {
		return fail(
			400,
			'INVALID_REQUEST',
			'An account, a credit pack and an idempotency key are required.',
		)
	}
	const account = await accountById(request.payload, body.data.accountId)
	if (account === undefined) {
		return fail(404, 'NO_BILLING_ACCOUNT', 'That account does not exist.')
	}
	const quote = await quoteIn(request.payload, input.catalog, input.rates, {
		pack: body.data.pack,
		currency: body.data.currency ?? input.catalog.currency,
	})
	if (!quote.ok) {
		return fail(400, quote.error.code, quote.error.message)
	}
	const recorded = await manualPayment(request.payload, {
		account,
		quote: quote.value,
		quoteMinutes: input.catalog.quoteMinutes,
		reference: manualReference(body.data.key),
	})
	if (recorded === 'KEY_CONFLICT') {
		return fail(409, 'KEY_CONFLICT', 'This key already belongs to a different payment.')
	}
	if (recorded === 'BILLING_BUSY') {
		return fail(503, busy.code, busy.message)
	}
	const { payment, replayed } = recorded
	// Confirming grants once, so a replay also completes a first attempt that stopped before it,
	// and a duplicate confirming at the same moment may simply run again after a write conflict.
	const confirmed = await retryTransient(
		async () =>
			paymentOperations(input.catalog).confirm(request.payload, {
				reference: payment.reference,
				provider: MANUAL,
				providerRef: body.data.providerRef ?? `staff:${String(request.user?.id)}`,
			}),
		APPEND_ATTEMPTS,
	)
	if (!confirmed.ok) {
		return fail(503, confirmed.error.code, confirmed.error.message)
	}
	return Response.json({ reference: payment.reference, status: 'confirmed', replayed })
}

/**
 * @description Staff refund a payment. A gateway that refunds through its API reverses the credits
 * when its refund notice arrives; a manual payment, or a gateway that cannot refund, reverses them
 * at once.
 */
async function refund(input: BillingEndpointInput, request: PayloadRequest) {
	const refused = await privilegedRefusal(
		input,
		request,
		input.access.payments,
		'Only staff refund payments.',
	)
	if (refused !== undefined) {
		return refused
	}
	// No body asks to refund everything not yet refunded.
	const body = refundRequestSchema.safeParse((await bodyOf(request)) ?? {})
	if (!body.success) {
		return fail(400, 'INVALID_REQUEST', 'A refund amount must be a positive whole number.')
	}
	const route = refundRoute.safeParse(request.routeParams)
	const payment = route.success
		? await paymentByReference(request.payload, route.data.reference)
		: undefined
	if (payment === undefined) {
		return fail(404, 'UNKNOWN_PAYMENT', 'No such payment.')
	}
	const left = payment.amount - payment.refunded
	const amount = Math.min(body.data.amount ?? left, left)
	if (payment.status !== 'confirmed' || amount <= 0) {
		return fail(409, 'NOT_REFUNDABLE', 'This payment cannot be refunded.')
	}
	const gateway = input.gateways.find((candidate) => candidate.provider === payment.provider)
	if (gateway?.refund !== undefined && payment.providerRef !== undefined) {
		const requested = await gateway.refund({
			reference: payment.reference,
			providerRef: payment.providerRef,
			amount,
			refunded: payment.refunded,
			currency: payment.currency,
			idempotencyKey: `refund:${payment.reference}:${String(payment.refunded)}:${String(amount)}`,
		})
		if (!requested.ok) {
			return fail(502, requested.error.code, requested.error.message)
		}
		return Response.json(refundResponseSchema.parse({ status: 'requested' }))
	}
	const reversed = await paymentOperations(input.catalog).reverse(request.payload, {
		reference: payment.reference,
		amount,
		cause: 'refund',
		eventId: `staff:${String(payment.refunded)}:${String(amount)}`,
	})
	if (!reversed.ok) {
		return fail(409, reversed.error.code, reversed.error.message)
	}
	return Response.json(refundResponseSchema.parse({ status: 'reversed' }))
}

/** @description The commerce endpoints for a billing runtime. */
export function commerceEndpoints(input: BillingEndpointInput): Endpoint[] {
	return [
		{
			handler: async (request) => checkout(input, request),
			method: 'post',
			path: '/credit-packs/checkout',
		},
		{
			handler: async (request) => buyOffer(input, request),
			method: 'post',
			path: '/offers/purchase',
		},
		{
			handler: async (request) => recordManualPayment(input, request),
			method: 'post',
			path: '/payments',
		},
		{
			handler: async (request) => refund(input, request),
			method: 'post',
			path: '/payments/:reference/refund',
		},
		...reviewEndpoints(input),
		...gatewayEndpoints(input),
	]
}
