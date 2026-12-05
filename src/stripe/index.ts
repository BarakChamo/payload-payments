/**
 * @description Stripe as billing's payment gateway and subscription provider, and the catalog sync
 * that creates its products, prices and meters. `stripeBilling` gives a `PaymentGateway` for credit
 * packs and a `SubscriptionProvider` for plans, plan changes, the customer portal and overage. They
 * share one signed webhook URL, `<basePath>/providers/stripe/webhook`: billing's notice route reads
 * it through the gateway, and hands events that are not about packs to the subscriptions. Plan and
 * overage prices are found by the lookup keys the sync gave them; credit packs charge their quote
 * inline.
 *
 * @example
 * 	const stripe = stripeBilling(catalog, { secretKey, webhookSecret })
 * 	billingPlugin({ ...options, payments: [stripe.payments], subscriptions: stripe.subscriptions })
 */

import { invariant } from '@tenets/invariant'
import { Stripe } from 'stripe'

import type { PaymentGateway } from '../gateway/index.js'
import type { BillingCatalog } from '../index.js'
import { customerRefOf } from '../plugin/index.js'
import type { SubscriptionProvider } from '../plugin/index.js'
import { PROVIDER, customerResolver } from './customers.js'
import { stripePaymentGateway } from './payments.js'
import { stripePlanChanges } from './plan-changes.js'
import { subscriptionNotices } from './subscription-notices.js'
import { stripeSubscriptions, subscriptionRecorder } from './subscriptions.js'

export {
	desiredStripeCatalog,
	meterEventName,
	overageLookupKey,
	planLookupKey,
	planStripeChanges,
	syncStripeCatalog,
} from './catalog.js'
export type { StripePortalOptions } from './portal.js'
export { STRIPE_WEBHOOK_EVENTS, checkStripeWebhook, stripeWebhookUrl } from './webhooks.js'
export type { StripeWebhookCheck } from './webhooks.js'
export type { ExistingStripeCatalog, ExistingTaxBehavior, StripeSyncPlan } from './catalog.js'

/** @description Stripe credentials, and whether Stripe Tax collects tax. */
export interface StripeSettings {
	readonly secretKey: string
	readonly webhookSecret: string
	/**
	 * @description Milliseconds before a Stripe request times out. 20 seconds by default. Applies to
	 * the client billing builds; a client you pass in keeps its own.
	 */
	readonly timeoutMs?: number | undefined
	/**
	 * @description How often the SDK retries a request that failed on the network or with a 409 or
	 * 5xx. 1 by default: writes carry idempotency keys, so a retry is safe.
	 */
	readonly maxNetworkRetries?: number | undefined
	/**
	 * @description The Stripe customer portal configuration `openPortal` uses. By default billing
	 * finds the one `syncStripeCatalog` created, by its `billing_catalog` metadata.
	 */
	readonly portalConfiguration?: string | undefined
	/**
	 * @description Has Stripe Tax add tax on top of every price at Checkout, for packs and
	 * subscriptions. Needs Stripe Tax set up: a head office address and a registration wherever tax
	 * is collected. Off by default.
	 */
	readonly automaticTax?: boolean | undefined
}

/** @description Stripe's providers, and the client they share. */
export interface StripeBilling {
	readonly client: Stripe
	readonly payments: PaymentGateway
	readonly subscriptions: SubscriptionProvider
}

/** @description Resolves the current price at checkout, including transfers after a catalog sync. */
function priceResolver(stripe: Stripe) {
	return async (lookupKey: string) => {
		const prices = await stripe.prices.list({ active: true, limit: 1, lookup_keys: [lookupKey] })
		const [price] = prices.data
		invariant(
			price !== undefined,
			`Missing Stripe price ${lookupKey}; sync the catalog to Stripe with syncStripeCatalog first.`,
		)
		return price.id
	}
}

/**
 * @description A Stripe client over the web-platform `fetch`, looked up at each call so a runtime
 * or test that replaces `globalThis.fetch` later still carries Stripe's requests. Requests time out
 * after `timeoutMs` (20 seconds) and retry `maxNetworkRetries` times (once): billing's writes carry
 * idempotency keys, so a retry is safe. Use it for scripts too:
 * `syncStripeCatalog(stripeClient({ secretKey }), catalog)`.
 */
export function stripeClient(settings: {
	readonly secretKey: string
	readonly timeoutMs?: number | undefined
	readonly maxNetworkRetries?: number | undefined
}): Stripe {
	const { secretKey, timeoutMs = 20_000, maxNetworkRetries = 1 } = settings
	return new Stripe(secretKey, {
		httpClient: Stripe.createFetchHttpClient(async (input, init) => globalThis.fetch(input, init)),
		maxNetworkRetries,
		timeout: timeoutMs,
	})
}

/** @description Builds Stripe's providers for a catalog; constructing them makes no request. */
export function stripeBilling(
	catalog: BillingCatalog,
	settings: StripeSettings,
	stripe = stripeClient(settings),
): StripeBilling {
	const priceOf = priceResolver(stripe)
	const customerOf = customerResolver(stripe)
	const sync = subscriptionRecorder(stripe, catalog)
	const { webhookSecret, automaticTax = false, portalConfiguration } = settings
	return {
		client: stripe,
		payments: stripePaymentGateway({ stripe, webhookSecret, automaticTax }),
		subscriptions: {
			...stripeSubscriptions({
				catalog,
				stripe,
				priceOf,
				customerOf,
				automaticTax,
				portalConfiguration,
			}),
			changes: stripePlanChanges({ catalog, stripe, priceOf, sync }),
			receiveNotice: subscriptionNotices({ catalog, stripe, webhookSecret, sync }),
			accountRenamed: async (payload, account) => {
				const customer = await customerRefOf(payload, PROVIDER, account.id)
				if (customer !== undefined) {
					await stripe.customers.update(customer, { name: account.name })
				}
			},
		},
	}
}
