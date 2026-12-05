/**
 * @description Stripe subscriptions as billing records them: a subscription is read from Stripe and
 * recorded whenever a webhook says it changed, and after billing changes it, so plans, trials,
 * cancellations and scheduled changes are read from billing without calling Stripe. Checkout
 * subscribes an account through a hosted Checkout session, and the customer portal is Stripe's.
 */

import { err, ok } from '@tenets/result'
import type { Payload } from 'payload'
import type { Stripe } from 'stripe'

import type { BillingCatalog } from '../index.js'
import { accountOfCustomer, recordSubscription } from '../plugin/index.js'
import type { Account, SubscriptionProvider, SubscriptionStatus } from '../plugin/index.js'
import { meterEventName, overageLookupKey, planLookupKey } from './catalog.js'
import { PROVIDER } from './customers.js'
import { planOfProduct } from './invoices.js'
import { portalConfigurationResolver } from './portal.js'
import { checkoutTax } from './tax.js'

/** @description The current price id for a lookup key the catalog sync created. */
export type PriceOf = (lookupKey: string) => Promise<string>

const STATUSES: Readonly<Record<Stripe.Subscription.Status, SubscriptionStatus>> = {
	incomplete: 'incomplete',
	incomplete_expired: 'canceled',
	trialing: 'trialing',
	active: 'active',
	past_due: 'past_due',
	unpaid: 'unpaid',
	canceled: 'canceled',
	// A paused subscription bills nothing but still holds the account's plan.
	paused: 'unpaid',
}

const seconds = (value: number | null | undefined) =>
	value === null || value === undefined ? undefined : new Date(value * 1000)

const idOf = (value: string | { readonly id: string } | null) =>
	typeof value === 'string' ? value : value?.id

/** @description The catalog plan item of a subscription, if it sells one. */
export function planItem(catalog: BillingCatalog, subscription: Stripe.Subscription) {
	const sold = subscription.items.data.map((item) => ({
		item,
		plan: planOfProduct(catalog, item.price.product),
	}))
	const found = sold.find((entry) => entry.plan !== undefined)
	return found?.plan === undefined ? undefined : { item: found.item, plan: found.plan }
}

/** @description The plan the next phase of an active schedule moves to, and when. */
async function scheduledChange(
	stripe: Stripe,
	catalog: BillingCatalog,
	subscription: Stripe.Subscription,
): Promise<{ readonly plan: string; readonly at: Date } | undefined> {
	const id = idOf(subscription.schedule)
	const schedule =
		id === undefined
			? undefined
			: await stripe.subscriptionSchedules.retrieve(id, { expand: ['phases.items.price'] })
	const now = Date.now() / 1000
	const next =
		schedule?.status === 'active'
			? schedule.phases.find((phase) => phase.start_date > now)
			: undefined
	const plan = next?.items
		.map((item) => (typeof item.price === 'string' ? undefined : item.price))
		.map((price) => (price !== undefined && 'product' in price ? price.product : undefined))
		.map((product) => planOfProduct(catalog, product))
		.find((key) => key !== undefined)
	return next === undefined || plan === undefined
		? undefined
		: { plan, at: new Date(next.start_date * 1000) }
}

/**
 * @description The billing account a Stripe subscription belongs to: the account whose customer it
 * bills. Never its metadata: databases sharing one Stripe account receive each other's events, and
 * the account id another database wrote there may name a different account here.
 */
async function subscriptionAccount(payload: Payload, subscription: Stripe.Subscription) {
	const customer = idOf(subscription.customer)
	return customer === undefined ? undefined : accountOfCustomer(payload, PROVIDER, customer)
}

/**
 * @description Reads a subscription from Stripe and records it. Subscriptions outside the catalog,
 * or for customers billing did not create, are ignored.
 */
export function subscriptionRecorder(stripe: Stripe, catalog: BillingCatalog) {
	return async (payload: Payload, id: string): Promise<void> => {
		const subscription = await stripe.subscriptions.retrieve(id)
		const sold = planItem(catalog, subscription)
		const account = await subscriptionAccount(payload, subscription)
		if (sold === undefined || account === undefined) {
			return
		}
		const { item, plan } = sold
		const periodEnd = seconds(item.current_period_end)
		await recordSubscription(payload, {
			account,
			provider: PROVIDER,
			reference: subscription.id,
			plan,
			// A status newer than this adapter does not hold the plan.
			status: STATUSES[subscription.status] ?? 'incomplete',
			annual: item.price.recurring?.interval === 'year',
			periodStart: seconds(item.current_period_start),
			periodEnd,
			trialEnd: seconds(subscription.trial_end),
			cancelAt:
				seconds(subscription.cancel_at) ??
				(subscription.cancel_at_period_end ? periodEnd : undefined),
			scheduledChange: await scheduledChange(stripe, catalog, subscription),
		})
	}
}

const unavailable = (message: string) =>
	err({ code: 'PROVIDER_UNAVAILABLE' as const, provider: PROVIDER, message })

/** @description What the Stripe subscription provider is built from. */
export interface StripeSubscriptionInput {
	readonly catalog: BillingCatalog
	readonly stripe: Stripe
	readonly priceOf: PriceOf
	readonly customerOf: (payload: Payload, account: Account) => Promise<string>
	/** @description Whether Checkout has Stripe Tax add tax on top of the plan's price. */
	readonly automaticTax?: boolean | undefined
	/** @description The portal configuration to open; found by the catalog's metadata when unset. */
	readonly portalConfiguration?: string | undefined
}

/** @description Stripe's subscription provider, less plan changes and its webhook. */
export function stripeSubscriptions(
	input: StripeSubscriptionInput,
): Pick<SubscriptionProvider, 'name' | 'startCheckout' | 'openPortal' | 'reportUsage'> {
	const { catalog, stripe, priceOf, customerOf, automaticTax = false } = input
	const portalOf = portalConfigurationResolver({
		stripe,
		catalogId: catalog.id,
		configured: input.portalConfiguration,
	})
	const overageMeters = Object.keys(catalog.meters).filter(
		(meter) => catalog.meters[meter]?.overage !== undefined,
	)
	return {
		name: PROVIDER,
		startCheckout: async ({ payload, account, plan, annual, trialDays, returnUrl }) => {
			try {
				const planPrice = await priceOf(planLookupKey(catalog, plan, annual ? 'year' : 'month'))
				// Every paid plan carries the metered overage prices, so overage lands on its invoice.
				const overage = await Promise.all(
					overageMeters.map(async (meter) => ({
						price: await priceOf(overageLookupKey(catalog, meter)),
					})),
				)
				const metadata = {
					billingAccount: account.id,
					billingCatalog: catalog.id,
					billingPlan: plan,
				}
				const session = await stripe.checkout.sessions.create({
					...checkoutTax(automaticTax),
					mode: 'subscription',
					customer: await customerOf(payload, account),
					line_items: [{ price: planPrice, quantity: 1 }, ...overage],
					metadata,
					subscription_data: {
						metadata,
						...(trialDays > 0 ? { trial_period_days: trialDays } : {}),
					},
					success_url: returnUrl,
					cancel_url: returnUrl,
				})
				return session.url === null
					? unavailable('Checkout is unavailable.')
					: ok({ url: session.url })
			} catch (error) {
				payload.logger.error({ err: error, msg: 'Stripe subscription Checkout could not start' })
				return unavailable('Checkout is unavailable. Try again shortly.')
			}
		},
		openPortal: async ({ payload, account, returnUrl }) => {
			try {
				const configuration = await portalOf(payload.logger)
				const portal = await stripe.billingPortal.sessions.create({
					...(configuration === undefined ? {} : { configuration }),
					customer: await customerOf(payload, account),
					return_url: returnUrl,
				})
				return ok({ url: portal.url })
			} catch (error) {
				payload.logger.error({ err: error, msg: 'Stripe billing portal could not open' })
				return unavailable('The billing portal is unavailable. Try again shortly.')
			}
		},
		reportUsage: async ({ payload, account, meter, quantity, key }) => {
			await stripe.billing.meterEvents.create({
				event_name: meterEventName(catalog, meter),
				// The ledger key doubles as Stripe's idempotency identifier.
				identifier: key,
				payload: {
					stripe_customer_id: await customerOf(payload, account),
					value: String(quantity),
				},
			})
		},
	}
}
