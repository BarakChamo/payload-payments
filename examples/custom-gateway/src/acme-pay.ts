/**
 * @description A payment gateway for a fictional REST provider, Acme Pay, written as a provider
 * package would be. Acme answers HTTP 200 with a result code inside the body, signs notices with
 * HMAC-SHA512, and names currencies in upper case. The adapter uses only
 * `payload-payments/gateway` (`defineGateway`, `gatewayFetch` with a schema per answer,
 * `resultCodeReader`, and the signature helpers) and has no Payload code: the billing plugin is
 * the one adapter that turns any gateway into checkouts, notices, lookups and reconcile runs.
 */

import { err, ok } from '@tenets/result'
import {
	constantTimeEqual,
	defineGateway,
	gatewayError,
	gatewayFetch,
	hmac,
	resultCodeReader,
} from 'payload-payments/gateway'
import type { PaymentGateway } from 'payload-payments/gateway'
import { z } from 'zod'

/**
 * @description The provider name billing knows Acme by; its notices go to
 * `.../providers/acme_pay/webhook`.
 */
export const ACME_PAY = 'acme_pay'
/** @description Acme's API. */
export const ACME_API = 'https://api.acme.example'
/** @description The header Acme signs its notices in. */
export const ACME_SIGNATURE = 'x-acme-signature'

const envelope = <T extends z.ZodType>(data: T) =>
	z.object({ code: z.string(), data: data.optional() })
const started = envelope(z.object({ id: z.string(), url: z.string() }))
const looked = envelope(
	z.object({
		reference: z.string(),
		state: z.enum(['OPEN', 'PROCESSING', 'PAID', 'FAILED']),
		amount: z.number(),
		currency: z.string(),
		transaction: z.string().nullable(),
	}),
)
const notice = z.object({ event: z.string(), data: z.object({ reference: z.string() }) })

/** @description Acme's states, as billing reads them; PAID without a transaction is still pending. */
const STATES = { OPEN: 'open', PROCESSING: 'pending', PAID: 'pending', FAILED: 'failed' } as const

/** @description What Acme Pay needs: its key, and a transport tests can replace. */
export interface AcmeSettings {
	readonly secretKey: string
	readonly fetch?: typeof fetch
}

/** @description Acme reports success as `00` and an unknown payment as `02`, inside an HTTP 200. */
const codes = resultCodeReader({
	provider: ACME_PAY,
	code: (body) => z.object({ code: z.string() }).safeParse(body).data?.code,
	ok: ['00'],
	notFound: ['02'],
})

/** @description Acme Pay as a credit-pack payment gateway. */
export function acmePay(settings: AcmeSettings): PaymentGateway {
	const headers = {
		authorization: `Bearer ${settings.secretKey}`,
		'content-type': 'application/json',
	}
	const call = async <T>(path: string, schema: z.ZodType<T>, body?: unknown) =>
		gatewayFetch({
			provider: ACME_PAY,
			url: `${ACME_API}${path}`,
			schema,
			...(settings.fetch === undefined ? {} : { fetch: settings.fetch }),
			init:
				body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) },
		})
	return defineGateway({
		provider: ACME_PAY,
		currencies: ['ngn', 'ghs'],
		minimums: { ngn: 10_000 },
		// Acme's checkouts never expire; billing's quote still guards a late payment.
		startCheckout: async (request) => {
			const answered = await call('/checkouts', started, {
				reference: request.reference,
				amount: request.amount,
				// Acme names currencies in upper case; billing stores them in lower case.
				currency: request.currency.toUpperCase(),
				callback_url: request.returnUrl,
				notify_url: request.noticeUrl,
			})
			const checked = answered.ok ? codes(answered.value) : answered
			if (!checked.ok) {
				return checked
			}
			const { data } = checked.value
			return data === undefined
				? err(gatewayError(ACME_PAY, 'INVALID_RESPONSE', 'Acme returned no checkout.'))
				: ok({ redirectUrl: data.url, checkoutRef: data.id })
		},
		lookup: async (keys) => {
			const answered = await call(`/checkouts/by-reference/${keys.reference}`, looked)
			const checked = answered.ok ? codes(answered.value) : answered
			if (!checked.ok) {
				return checked
			}
			const { data } = checked.value
			if (data === undefined) {
				return err(gatewayError(ACME_PAY, 'INVALID_RESPONSE', 'Acme returned no payment.'))
			}
			const summary = { state: data.state }
			if (data.state === 'PAID' && data.transaction !== null) {
				const { reference, amount, currency, transaction } = data
				return ok({
					status: 'paid',
					reference,
					amount,
					currency,
					providerRef: transaction,
					summary,
				})
			}
			return ok({ status: STATES[data.state], reference: data.reference, summary })
		},
		readNotice: async (received) => {
			const signature = received.headers.get(ACME_SIGNATURE) ?? ''
			if (!constantTimeEqual(signature, hmac('sha512', settings.secretKey, received.body))) {
				return err({ code: 'BAD_SIGNATURE', message: 'The Acme signature is invalid.' })
			}
			const parsed = notice.safeParse(JSON.parse(received.body))
			if (!parsed.success || !parsed.data.event.startsWith('charge.')) {
				return ok({ kind: 'unrelated' })
			}
			// The notice only names the payment; billing asks Acme what happened.
			return ok({ kind: 'payment', reference: parsed.data.data.reference })
		},
		acknowledgement: () => Response.json({ received: true }),
	})
}
