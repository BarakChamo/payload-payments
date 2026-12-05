/**
 * @description The routes billing owns for its providers: one notice route per provider name at
 * `<basePath>/providers/<name>/webhook`, and the reconcile route a scheduler calls. A notice the
 * gateway cannot verify answers 400 and changes nothing; one billing could not settle now answers
 * 503 so the provider sends it again; a notice that is not about a payment goes to the
 * subscription provider of the same name.
 */

import type { Endpoint, PayloadRequest } from 'payload'

import { constantTimeEqual } from '../gateway/index.js'
import type { Notice, PaymentGateway } from '../gateway/index.js'
import { fail } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { applyNotice, reconcile } from './gateways.js'
import type { SettleError } from './gateways.js'
import type { SubscriptionProvider } from './subscription-provider.js'
import { retryTransient } from './write-conflicts.js'

/** @description Attempts for a subscription notice that loses a write race; notices are idempotent. */
const NOTICE_ATTEMPTS = 4

/** @description Errors the provider should retry: billing or the provider was busy or down. */
const RETRY = new Set(['PROVIDER_UNAVAILABLE', 'BILLING_BUSY', 'INVALID_RESPONSE'])

/** @description The notice as it arrived. */
async function noticeOf(request: PayloadRequest): Promise<Notice> {
	return { headers: request.headers, body: (await request.text?.()) ?? '' }
}

/** @description Hands a notice to the subscription provider, if it takes them. */
async function forward(
	subscriptions: SubscriptionProvider | undefined,
	request: PayloadRequest,
	notice: Notice,
): Promise<Response | undefined> {
	const receiveNotice = subscriptions?.receiveNotice
	if (subscriptions === undefined || receiveNotice === undefined) {
		return undefined
	}
	try {
		// A replay racing the original can lose a MongoDB write conflict; apply it again here rather
		// than asking the provider to redeliver.
		const received = await retryTransient(
			async () => receiveNotice.call(subscriptions, request.payload, notice),
			NOTICE_ATTEMPTS,
		)
		return received.ok ? undefined : fail(400, received.error.code, received.error.message)
	} catch (error) {
		request.payload.logger.error({
			err: error,
			provider: subscriptions.name,
			msg: 'Notice not applied',
		})
		return fail(503, 'RETRY', 'The notice could not be applied now. Send it again.')
	}
}

/** @description Answers a settle error: retry what may pass later, acknowledge what never will. */
function unsettled(request: PayloadRequest, gateway: PaymentGateway, error: SettleError) {
	request.payload.logger.warn({
		code: error.code,
		provider: gateway.provider,
		msg: 'Notice not applied',
	})
	return RETRY.has(error.code)
		? fail(503, 'RETRY', 'The notice could not be applied now. Send it again.')
		: gateway.acknowledgement()
}

async function receive(
	input: BillingEndpointInput,
	gateway: PaymentGateway | undefined,
	subscriptions: SubscriptionProvider | undefined,
	request: PayloadRequest,
): Promise<Response> {
	const notice = await noticeOf(request)
	if (gateway === undefined) {
		return (await forward(subscriptions, request, notice)) ?? Response.json({ received: true })
	}
	const read = await gateway.readNotice(notice)
	if (!read.ok) {
		return fail(400, read.error.code, read.error.message)
	}
	if (read.value.kind === 'unrelated') {
		return (await forward(subscriptions, request, notice)) ?? gateway.acknowledgement()
	}
	const applied = await applyNotice(
		request.payload,
		input.catalog,
		gateway,
		read.value,
		input.fraudWarnings,
	)
	return applied.ok ? gateway.acknowledgement() : unsettled(request, gateway, applied.error)
}

/** @description Whether the caller holds the reconcile secret. */
function scheduled(request: PayloadRequest, secret: string): boolean {
	const header = request.headers.get('authorization') ?? ''
	return constantTimeEqual(header, `Bearer ${secret}`)
}

/** @description The notice routes for every provider, and the reconcile route when configured. */
export function gatewayEndpoints(input: BillingEndpointInput): Endpoint[] {
	const names = new Set([
		...input.gateways.map((gateway) => gateway.provider),
		...(input.subscriptions === undefined ? [] : [input.subscriptions.name]),
	])
	const notices: Endpoint[] = [...names].map((name) => {
		const gateway = input.gateways.find((candidate) => candidate.provider === name)
		const subscriptions = input.subscriptions?.name === name ? input.subscriptions : undefined
		return {
			method: 'post',
			path: `/providers/${name}/webhook`,
			handler: async (request) => receive(input, gateway, subscriptions, request),
		}
	})
	const { reconcile: settings } = input
	if (settings === undefined) {
		return notices
	}
	const run = async (request: PayloadRequest) => {
		if (!scheduled(request, settings.secret)) {
			return fail(401, 'UNAUTHENTICATED', 'The reconcile secret is required.')
		}
		const report = await reconcile(request.payload, input.catalog, input.gateways, {
			batch: settings.batch ?? 25,
		})
		return Response.json(report)
	}
	return [
		...notices,
		// A scheduler such as Vercel Cron calls with GET.
		{ method: 'get', path: '/payments/reconcile', handler: run },
		{ method: 'post', path: '/payments/reconcile', handler: run },
	]
}
