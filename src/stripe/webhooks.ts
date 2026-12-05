/**
 * @description The Stripe webhook endpoint billing needs: the events it handles, the URL billing
 * serves them at, and a check that an endpoint in the Stripe account subscribes to them. The check
 * never creates or deletes an endpoint: a new endpoint's signing secret is shown once, and storing
 * it belongs to the host.
 */

import type { Stripe } from 'stripe'

/**
 * @description The events billing handles. `required` are always needed. `optional` is needed when
 * the plugin's `fraudWarnings` option is not `'log'`: it is the early fraud warning billing acts
 * on.
 */
export const STRIPE_WEBHOOK_EVENTS = {
	required: [
		'checkout.session.completed',
		'checkout.session.async_payment_succeeded',
		'checkout.session.async_payment_failed',
		'checkout.session.expired',
		'customer.subscription.created',
		'customer.subscription.updated',
		'customer.subscription.deleted',
		'subscription_schedule.updated',
		'subscription_schedule.released',
		'subscription_schedule.canceled',
		'invoice.paid',
		'refund.created',
		'refund.updated',
		'charge.dispute.created',
		'charge.dispute.closed',
	],
	optional: ['radar.early_fraud_warning.created'],
} as const

/**
 * @description The URL billing serves Stripe's webhook at. `basePath` defaults to `/api/billing`:
 * Payload's API route plus the plugin's `endpoints.basePath`. A host that mounts Payload's API
 * elsewhere, such as `/admin/api`, passes `/admin/api/billing`.
 */
export function stripeWebhookUrl(origin: string, basePath = '/api/billing'): string {
	return `${origin.replace(/\/+$/u, '')}${basePath}/providers/stripe/webhook`
}

/** @description What `checkStripeWebhook` found about the endpoint at a URL. */
export interface StripeWebhookCheck {
	/** @description Whether an endpoint with exactly this URL exists. */
	readonly found: boolean
	/** @description The endpoint's id; `null` when none was found. */
	readonly endpoint: string | null
	/** @description Whether the endpoint's status is `enabled`. */
	readonly enabled: boolean
	/** @description Required events the endpoint did not subscribe to, before any fix. */
	readonly missing: readonly string[]
	/** @description Optional events the endpoint did not subscribe to, before any fix. */
	readonly missingOptional: readonly string[]
	/** @description Events `fix` subscribed the endpoint to. */
	readonly added: readonly string[]
}

type EnabledEvent = Stripe.WebhookEndpointUpdateParams.EnabledEvent

/** @description Stripe validates event names; this only narrows a name for the SDK's union type. */
function isEnabledEvent(value: string): value is EnabledEvent {
	return value.length > 0
}

/**
 * @description Checks the Stripe endpoint at `url` subscribes to the events billing handles. An
 * endpoint enabled for `'*'` misses nothing. With `fix` it adds the missing events (the optional
 * ones too when `optional` is set) to the endpoint, never removing one. It never creates or deletes
 * an endpoint. Stripe errors propagate: this runs as an operator command.
 */
export async function checkStripeWebhook(
	stripe: Stripe,
	url: string,
	options: { readonly fix?: boolean | undefined; readonly optional?: boolean | undefined } = {},
): Promise<StripeWebhookCheck> {
	const { fix = false, optional = false } = options
	const endpoints = await stripe.webhookEndpoints
		.list({ limit: 100 })
		.autoPagingToArray({ limit: 1000 })
	const endpoint = endpoints.find((candidate) => candidate.url === url)
	if (endpoint === undefined) {
		return {
			found: false,
			endpoint: null,
			enabled: false,
			missing: [],
			missingOptional: [],
			added: [],
		}
	}
	const subscribed = new Set(endpoint.enabled_events)
	const everything = subscribed.has('*')
	const absent = (events: readonly string[]) =>
		everything ? [] : events.filter((event) => !subscribed.has(event))
	const missing = absent(STRIPE_WEBHOOK_EVENTS.required)
	const missingOptional = absent(STRIPE_WEBHOOK_EVENTS.optional)
	const added = fix ? [...missing, ...(optional ? missingOptional : [])] : []
	if (added.length > 0) {
		await stripe.webhookEndpoints.update(endpoint.id, {
			enabled_events: [...endpoint.enabled_events, ...added].filter((event) =>
				isEnabledEvent(event),
			),
		})
	}
	return {
		found: true,
		endpoint: endpoint.id,
		enabled: endpoint.status === 'enabled',
		missing,
		missingOptional,
		added,
	}
}
