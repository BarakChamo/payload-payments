/**
 * @description Stripe as billing's card gateway and subscription provider. `stripeBilling` returns
 * both, and they share one signed webhook URL, `/api/billing/providers/stripe/webhook`. The factory
 * takes the Stripe keys and, for tests, a Stripe client. It builds on the plugin's test host
 * (`payload-payments/plugin/testing`), which stands in for an app's users and accounts;
 * `payload.config.ts` shows the same options on a real host.
 */

import type { Config, SanitizedConfig } from 'payload'
import { testHostConfig } from 'payload-payments/plugin/testing'
import { stripeBilling } from 'payload-payments/stripe'
import type { StripeSettings } from 'payload-payments/stripe'
import type { Stripe } from 'stripe'

import { catalog } from './catalog.js'

/** @description What the Stripe example is built from. */
export interface StripeExampleOptions {
	readonly db: Config['db']
	readonly stripe: StripeSettings
	/** @description A Stripe client to use instead of one over `fetch`, such as an emulator's. */
	readonly client?: Stripe
}

/** @description Billing's Stripe options: the card gateway and the subscription provider. */
export function stripeOptions(settings: StripeSettings, client?: Stripe) {
	const stripe =
		client === undefined
			? stripeBilling(catalog, settings)
			: stripeBilling(catalog, settings, client)
	return { payments: [stripe.payments], subscriptions: stripe.subscriptions }
}

export async function stripeExampleConfig(options: StripeExampleOptions): Promise<SanitizedConfig> {
	return testHostConfig({
		catalog,
		db: options.db,
		...stripeOptions(options.stripe, options.client),
	})
}
