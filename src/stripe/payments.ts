/**
 * @description Stripe as a credit-pack payment gateway, and the reference implementation of
 * `payload-payments/gateway`. A checkout is a hosted Checkout session charging the payment's
 * quote inline, so packs need no Stripe products or prices; a lookup retrieves the session (and its
 * payment intent) by the id billing kept; a notice is a signed webhook event; a refund is Stripe's
 * idempotent refund. Adaptive Pricing, which shows the buyer another currency, is reported in the
 * currency the session was created in. A quote is a price before tax: when Stripe Tax adds tax on
 * top, the outcome reports the subtotal, which is what billing quoted.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Stripe } from 'stripe'
import { z } from 'zod'

import { defineGateway, gatewayError } from '../gateway/index.js'
import type { GatewayError, NoticeHint, PaymentGateway, PaymentOutcome } from '../gateway/index.js'
import { PROVIDER } from './customers.js'
import { chargedFor, checkoutCharge, checkoutTax, quotedFor } from './tax.js'
import type { CheckoutCharge } from './tax.js'

/** @description What the Stripe gateway is built from. */
export interface StripeGatewayInput {
	readonly stripe: Stripe
	readonly webhookSecret: string
	/** @description Whether Checkout has Stripe Tax add tax on top of the quote. */
	readonly automaticTax?: boolean | undefined
}

const paymentEvents = new Set([
	'checkout.session.completed',
	'checkout.session.async_payment_succeeded',
	'checkout.session.async_payment_failed',
	'checkout.session.expired',
])

/** @description Billing's pre-tax amount, kept on a refund it asked Stripe for. */
const refundMetadataSchema = z.object({ billingRefund: z.string().regex(/^\d+$/u) })

const conversionSchema = z.object({
	amount_subtotal: z.number().optional(),
	amount_total: z.number(),
	source_currency: z.string(),
})

/** @description The Stripe id behind an expandable reference. */
const idOf = (value: string | { readonly id: string } | null | undefined) =>
	typeof value === 'string' ? value : value?.id

/** @description Billing's payment reference on a session it started. */
const referenceOf = (session: Stripe.Checkout.Session) => session.metadata?.['billingPayment']

/**
 * @description What a session charged before tax, in the currency it was created in. Adaptive
 * Pricing presents another currency to the shopper and reports the original amounts in
 * `currency_conversion`. The subtotal leaves out tax Stripe added on top; without tax it equals the
 * total, and a session that omits it (the emulator does) is read by its total.
 */
function chargedIn(session: Stripe.Checkout.Session) {
	// Parsed rather than trusted: older API versions and the emulator omit the field entirely.
	const converted = conversionSchema.safeParse(session.currency_conversion)
	if (converted.success) {
		const { amount_subtotal, amount_total, source_currency } = converted.data
		return { amount: amount_subtotal ?? amount_total, currency: source_currency }
	}
	const amount = session.amount_subtotal ?? session.amount_total
	return amount === null || session.currency === null
		? undefined
		: { amount, currency: session.currency }
}

/** @description Whether a completed but unpaid session's payment can no longer succeed. */
function intentFailed(session: Stripe.Checkout.Session): boolean {
	const intent = session.payment_intent
	return typeof intent === 'object' && intent !== null
		? intent.status === 'canceled' || intent.status === 'requires_payment_method'
		: false
}

/**
 * @description When the customer paid: when the intent's charge was made. A session without an
 * intent has no charge to read, and null means Stripe left out one it should have.
 */
function paidAtOf(session: Stripe.Checkout.Session): { paidAt?: Date } | null {
	const intent = session.payment_intent
	if (intent === null) {
		return {}
	}
	const charge = typeof intent === 'object' ? intent.latest_charge : null
	return typeof charge === 'object' && charge !== null
		? { paidAt: new Date(charge.created * 1000) }
		: null
}

/**
 * @description A Checkout session as a payment outcome; a paid session that does not say what it
 * charged, or when, is an answer billing cannot use.
 */
function outcomeOf(session: Stripe.Checkout.Session): Result<PaymentOutcome, GatewayError> {
	const reference = referenceOf(session) ?? ''
	const summary = { status: session.status, payment_status: session.payment_status }
	if (session.status === 'expired' || (session.status === 'complete' && intentFailed(session))) {
		return ok({ status: 'failed', reference, summary })
	}
	if (session.status !== 'complete') {
		return ok({ status: 'open', reference, summary })
	}
	if (session.payment_status === 'unpaid') {
		return ok({ status: 'pending', reference, summary })
	}
	const charged = chargedIn(session)
	if (charged === undefined) {
		return err(
			gatewayError(PROVIDER, 'INVALID_RESPONSE', 'Stripe did not say what the session charged.'),
		)
	}
	const paid = paidAtOf(session)
	if (paid === null) {
		return err(
			gatewayError(PROVIDER, 'INVALID_RESPONSE', 'Stripe did not say when the session was paid.'),
		)
	}
	return ok({
		status: 'paid',
		reference,
		...charged,
		...paid,
		providerRef: idOf(session.payment_intent) ?? session.id,
		summary,
	})
}

/**
 * @description The dispute state each Stripe dispute status means for billing. An inquiry that
 * closed (`warning_closed`) or a dispute that was prevented leaves the money with the merchant, so
 * it releases the payment like a won dispute; open inquiries, disputes and appeals hold it.
 */
const DISPUTE_STATES: Readonly<Record<string, 'opened' | 'won' | 'lost'>> = {
	warning_needs_response: 'opened',
	warning_under_review: 'opened',
	needs_response: 'opened',
	under_review: 'opened',
	appeal_needs_response: 'opened',
	appeal_under_review: 'opened',
	warning_closed: 'won',
	prevented: 'won',
	won: 'won',
	lost: 'lost',
}

/**
 * @description The dispute state a dispute's status reports, or null for a status billing does not
 * know.
 */
const disputeState = (dispute: Stripe.Dispute): 'opened' | 'won' | 'lost' | null =>
	DISPUTE_STATES[dispute.status] ?? null

/** @description What a verified Stripe event says about credit-pack payments. */
function hintOf(event: Stripe.Event): NoticeHint {
	const { object } = event.data
	if (
		paymentEvents.has(event.type) &&
		object.object === 'checkout.session' &&
		object.mode === 'payment'
	) {
		const reference = referenceOf(object)
		// A session without billing's reference was not started by billing.
		return reference === undefined
			? { kind: 'unrelated' }
			: { kind: 'payment', reference, checkoutRef: object.id }
	}
	if (
		(event.type === 'refund.created' || event.type === 'refund.updated') &&
		object.object === 'refund'
	) {
		const providerRef = idOf(object.payment_intent)
		return providerRef === undefined
			? { kind: 'unrelated' }
			: {
					kind: 'refund',
					providerRef,
					refundRef: object.id,
					amount: object.amount,
					succeeded: object.status === 'succeeded',
				}
	}
	if (
		(event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed') &&
		object.object === 'dispute'
	) {
		const providerRef = idOf(object.payment_intent)
		return providerRef === undefined
			? { kind: 'unrelated' }
			: { kind: 'dispute', providerRef, disputeRef: object.id, state: disputeState(object) }
	}
	if (
		event.type === 'radar.early_fraud_warning.created' &&
		object.object === 'radar.early_fraud_warning'
	) {
		const providerRef = idOf(object.payment_intent ?? null)
		return providerRef === undefined
			? { kind: 'unrelated' }
			: { kind: 'fraudWarning', providerRef, warningRef: object.id }
	}
	return { kind: 'unrelated' }
}

/** @description Verifies a webhook body with Stripe's signature check. */
export async function verifiedEvent(
	input: StripeGatewayInput,
	notice: { readonly headers: Headers; readonly body: string },
): Promise<Result<Stripe.Event, { code: 'BAD_SIGNATURE'; message: string }>> {
	try {
		return ok(
			await input.stripe.webhooks.constructEventAsync(
				notice.body,
				notice.headers.get('stripe-signature') ?? '',
				input.webhookSecret,
			),
		)
	} catch {
		return err({ code: 'BAD_SIGNATURE', message: 'Invalid Stripe signature.' })
	}
}

/** @description A Stripe customer for an account billing has none for yet. */
async function newCustomer(
	stripe: Stripe,
	customer: { readonly id: string; readonly name: string },
): Promise<string> {
	// No idempotency key: account ids repeat across databases sharing one Stripe account, so a key
	// built from one would hand this account another database's customer. Two first checkouts at
	// once leave one unused customer, and the first recorded is the account's.
	const created = await stripe.customers.create({
		metadata: { billingAccount: customer.id },
		name: customer.name,
	})
	return created.id
}

/**
 * @description What to ask Stripe to refund for billing's pre-tax `amount`. The rest of a Checkout
 * charge is refunded without an amount, so Stripe returns everything left, tax included; a part is
 * its share of the charge. Without a Checkout session there is nothing to convert.
 */
function refundAmount(
	charge: CheckoutCharge | undefined,
	request: { readonly amount: number; readonly refunded: number },
): { amount?: number } {
	if (charge === undefined) {
		return { amount: request.amount }
	}
	const after = request.refunded + request.amount
	return after >= charge.quoted
		? {}
		: { amount: chargedFor(charge, after) - chargedFor(charge, request.refunded) }
}

/**
 * @description A succeeded refund in billing's pre-tax units. One billing asked for carries its
 * amount; one made elsewhere, such as in the Dashboard, is converted by the charge's ratio. A
 * failed lookup throws, so the notice is answered as unreadable and Stripe delivers it again.
 */
async function refundedBeforeTax(stripe: Stripe, refund: Stripe.Refund): Promise<number> {
	const asked = refundMetadataSchema.safeParse(refund.metadata)
	if (asked.success) {
		return Number(asked.data.billingRefund)
	}
	const intent = idOf(refund.payment_intent)
	const charge = intent === undefined ? undefined : await checkoutCharge(stripe, intent)
	return charge === undefined ? refund.amount : quotedFor(charge, refund.amount)
}

/** @description Stripe as a credit-pack payment gateway. */
export function stripePaymentGateway(input: StripeGatewayInput): PaymentGateway {
	const { stripe } = input
	return defineGateway({
		provider: PROVIDER,
		// Stripe charges every currency a catalog sells.
		currencies: [],
		// Checkout sessions close between 30 minutes and a day after creation; a minute of margin.
		expiry: { minMinutes: 31, maxMinutes: 1439 },
		startCheckout: async (request) => {
			const customerRef =
				request.customer.reference ?? (await newCustomer(stripe, request.customer))
			const session = await stripe.checkout.sessions.create({
				...checkoutTax(input.automaticTax ?? false),
				cancel_url: request.returnUrl,
				customer: customerRef,
				...(request.expiresAt === undefined
					? {}
					: { expires_at: Math.floor(request.expiresAt.getTime() / 1000) }),
				// The quote as an inline line item: exactly the amount and currency quoted, before any
				// tax Stripe Tax adds on top.
				line_items: [
					{
						price_data: {
							currency: request.currency,
							product_data: { name: request.description },
							tax_behavior: 'exclusive',
							unit_amount: request.amount,
						},
						quantity: 1,
					},
				],
				metadata: { billingAccount: request.customer.id, billingPayment: request.reference },
				mode: 'payment',
				success_url: request.returnUrl,
			})
			return session.url === null
				? err(gatewayError(PROVIDER, 'INVALID_RESPONSE', 'Stripe returned no Checkout page.'))
				: ok({
						redirectUrl: session.url,
						checkoutRef: session.id,
						...(request.customer.reference === undefined ? { customerRef } : {}),
					})
		},
		lookup: async (keys) => {
			if (keys.checkoutRef === undefined) {
				return err(gatewayError(PROVIDER, 'NOT_FOUND', 'The payment has no Checkout session.'))
			}
			const session = await stripe.checkout.sessions.retrieve(keys.checkoutRef, {
				expand: ['payment_intent.latest_charge'],
			})
			return outcomeOf(session)
		},
		readNotice: async (notice) => {
			const verified = await verifiedEvent(input, notice)
			if (!verified.ok) {
				return verified
			}
			const hint = hintOf(verified.value)
			if (hint.kind === 'refund') {
				const { object } = verified.value.data
				return ok(
					hint.succeeded && object.object === 'refund'
						? { ...hint, amount: await refundedBeforeTax(stripe, object) }
						: hint,
				)
			}
			if (hint.kind !== 'dispute') {
				return ok(hint)
			}
			// Dispute events can arrive out of order, so the dispute is decided by its state now. A
			// failed lookup throws, which answers the notice as unreadable and Stripe delivers it again.
			const current = await stripe.disputes.retrieve(hint.disputeRef)
			return ok({ ...hint, state: disputeState(current) })
		},
		acknowledgement: () => Response.json({ received: true }),
		refund: async (request) => {
			const charge = await checkoutCharge(stripe, request.providerRef)
			await stripe.refunds.create(
				{
					payment_intent: request.providerRef,
					...refundAmount(charge, request),
					metadata: { billingPayment: request.reference, billingRefund: String(request.amount) },
				},
				{ idempotencyKey: request.idempotencyKey },
			)
			return ok(undefined)
		},
	})
}
