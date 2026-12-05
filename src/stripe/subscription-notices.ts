/**
 * @description The Stripe notices about subscriptions: billing's notice route hands them over when
 * the payment gateway finds they are not about a credit pack. A subscription, schedule or
 * subscription Checkout event records the subscription again from Stripe; a paid invoice is read
 * again from Stripe and its plan lines recorded as paid periods. Nothing is decided from the
 * event's own copy, whose shape follows the webhook endpoint's API version. An early fraud
 * warning is logged for an operator to review. Every handler is idempotent, so Stripe may
 * redeliver.
 */

import { ok } from '@tenets/result'
import type { Payload } from 'payload'
import type { Stripe } from 'stripe'

import type { BillingCatalog } from '../index.js'
import type { SubscriptionProvider } from '../plugin/index.js'
import { recordPaidInvoice } from './invoices.js'
import { verifiedEvent } from './payments.js'

/** @description What subscription notices are applied with. */
export interface SubscriptionNoticeInput {
	readonly catalog: BillingCatalog
	readonly stripe: Stripe
	readonly webhookSecret: string
	readonly sync: (payload: Payload, subscription: string) => Promise<void>
}

const idOf = (value: string | { readonly id: string } | null) =>
	typeof value === 'string' ? value : value?.id

/** @description An object's id, which an upcoming invoice does not have yet. */
const optionalId = (object: { readonly id?: string | undefined }) => object.id

/** @description The subscription an event is about, when it changes one. */
function subscriptionOfEvent(event: Stripe.Event): string | undefined {
	const { object } = event.data
	if (object.object === 'subscription') {
		return object.id
	}
	if (object.object === 'subscription_schedule') {
		return idOf(object.subscription)
	}
	if (object.object === 'checkout.session' && object.mode === 'subscription') {
		return idOf(object.subscription)
	}
	return undefined
}

/** @description Applies a verified Stripe event about subscriptions; others are ignored. */
async function applySubscriptionEvent(
	payload: Payload,
	input: SubscriptionNoticeInput,
	event: Stripe.Event,
): Promise<void> {
	if (event.type === 'radar.early_fraud_warning.created') {
		const warning = event.data.object
		payload.logger.warn({
			warning: warning.id,
			charge: idOf(warning.charge),
			paymentIntent: idOf(warning.payment_intent ?? null),
			fraudType: warning.fraud_type,
			msg: 'Stripe raised an early fraud warning; review the charge and consider refunding it.',
		})
		return
	}
	if (event.type === 'invoice.paid') {
		const invoice = optionalId(event.data.object)
		if (invoice !== undefined) {
			const current = await input.stripe.invoices.retrieve(invoice)
			await recordPaidInvoice(payload, input.catalog, input.stripe, current)
		}
		return
	}
	const subscription = subscriptionOfEvent(event)
	if (subscription !== undefined) {
		await input.sync(payload, subscription)
	}
}

/** @description Stripe's `receiveNotice` for its subscription provider. */
export function subscriptionNotices(
	input: SubscriptionNoticeInput,
): NonNullable<SubscriptionProvider['receiveNotice']> {
	return async (payload, notice) => {
		const verified = await verifiedEvent(input, notice)
		if (!verified.ok) {
			return verified
		}
		await applySubscriptionEvent(payload, input, verified.value)
		return ok(undefined)
	}
}
