/**
 * @description Plan changes on a Stripe subscription. Pricing reads the live subscription and, for
 * an immediate change, Stripe's prorated invoice preview; the quote binds the current price and
 * period end. Applying refuses a subscription that moved on, then updates it immediately, schedules
 * a downgrade at renewal through a subscription schedule, or sets it to cancel at period end. Every
 * write is idempotent per quote, and the subscription is recorded again afterwards.
 */

import type { Payload } from 'payload'
import type { Stripe } from 'stripe'
import { z } from 'zod'

import type { BillingCatalog } from '../index.js'
import { ChangeUnavailableError, customerRefOf } from '../plugin/index.js'
import type {
	ChangeInput,
	ChangeOutcome,
	PlanChanges,
	SubscriptionRecord,
} from '../plugin/index.js'
import { planLookupKey } from './catalog.js'
import { PROVIDER } from './customers.js'
import { planItem } from './subscriptions.js'
import type { PriceOf } from './subscriptions.js'

const binding = z.object({ source: z.string(), price: z.string().nullable(), end: z.number() })

/** @description The live Stripe subscription behind a record, and its catalog plan item. */
async function current(
	stripe: Stripe,
	catalog: BillingCatalog,
	payload: Payload,
	subscription: SubscriptionRecord,
) {
	const sub = await stripe.subscriptions.retrieve(subscription.reference)
	const customer = await customerRefOf(payload, PROVIDER, subscription.account)
	if (customer === undefined || sub.customer !== customer) {
		throw new ChangeUnavailableError('The subscription has changed.')
	}
	const sold = planItem(catalog, sub)
	if (sold === undefined) {
		throw new ChangeUnavailableError('The current price is outside this catalog.')
	}
	return { sub, item: sold.item }
}

type Current = Awaited<ReturnType<typeof current>>

const scheduleOf = (sub: Stripe.Subscription) =>
	typeof sub.schedule === 'string' ? sub.schedule : sub.schedule?.id

/** @throws { ChangeUnavailableError } While another change is pending on the subscription. */
function available(context: Current, retryDowngrade = false) {
	if (
		context.sub.pending_update ||
		context.sub.cancel_at_period_end ||
		context.sub.cancel_at !== null ||
		(context.sub.schedule !== null && !retryDowngrade)
	) {
		throw new ChangeUnavailableError('Resolve the pending subscription change first.')
	}
}

function nextPhaseItems(context: Current, price: string) {
	return context.sub.items.data.map((item) => ({
		price: item.id === context.item.id ? price : item.price.id,
		...(item.quantity === undefined ? {} : { quantity: item.quantity }),
	}))
}

function phaseItem(item: Stripe.SubscriptionSchedule.Phase.Item) {
	const price = typeof item.price === 'string' ? item.price : item.price.id
	return item.quantity === undefined ? { price } : { price, quantity: item.quantity }
}

/** @description Moves the subscription to `price` at the end of its paid period. */
async function scheduleDowngrade(stripe: Stripe, context: Current, price: string, key: string) {
	const schedule = await stripe.subscriptionSchedules.create(
		{ from_subscription: context.sub.id },
		{ idempotencyKey: `${key}-create` },
	)
	const attached = scheduleOf(context.sub)
	if (attached !== undefined && attached !== schedule.id) {
		throw new ChangeUnavailableError('The scheduled change has changed.')
	}
	const [first] = schedule.phases
	if (!first) {
		throw new ChangeUnavailableError('Stripe did not return a current phase.')
	}
	await stripe.subscriptionSchedules.update(
		schedule.id,
		{
			end_behavior: 'release',
			metadata: { source: 'billing', billingQuote: key },
			phases: [
				{
					start_date: first.start_date,
					end_date: context.item.current_period_end,
					items: first.items.map(phaseItem),
				},
				{
					start_date: context.item.current_period_end,
					items: nextPhaseItems(context, price),
					proration_behavior: 'none',
				},
			],
		},
		{ idempotencyKey: `${key}-schedule` },
	)
}

/** @description The prorated invoice Stripe would raise for moving the plan item to `price`. */
async function prorated(stripe: Stripe, context: Current, price: string, at: number) {
	return stripe.invoices.createPreview({
		subscription: context.sub.id,
		subscription_details: {
			proration_date: at,
			proration_behavior: 'always_invoice',
			items: [{ id: context.item.id, price, quantity: context.item.quantity ?? 1 }],
		},
	})
}

/** @description Stripe's plan changes, recording the subscription again after each write. */
export function stripePlanChanges(input: {
	readonly catalog: BillingCatalog
	readonly stripe: Stripe
	readonly priceOf: PriceOf
	readonly sync: (payload: Payload, id: string) => Promise<void>
}): PlanChanges {
	const { catalog, stripe, priceOf, sync } = input

	async function targetPrice(context: Current, change: ChangeInput['change']) {
		if (change.kind === 'cancel') {
			return null
		}
		const annual = context.item.price.recurring?.interval === 'year'
		return priceOf(planLookupKey(catalog, change.plan, annual ? 'year' : 'month'))
	}

	async function immediate(
		context: Current,
		price: string,
		at: number,
		amount: number,
		key: string,
	): Promise<ChangeOutcome> {
		const check = await prorated(stripe, context, price, at)
		if (check.amount_due !== amount) {
			throw new ChangeUnavailableError('The amount due changed. Request a new preview.')
		}
		const updated = await stripe.subscriptions.update(
			context.sub.id,
			{
				payment_behavior: 'pending_if_incomplete',
				proration_behavior: 'always_invoice',
				proration_date: at,
				items: [{ id: context.item.id, price, quantity: context.item.quantity ?? 1 }],
				expand: ['latest_invoice'],
			},
			{ idempotencyKey: key },
		)
		const invoice = updated.latest_invoice
		const pending = Boolean(updated.pending_update)
		return {
			status: pending ? 'pending_payment' : 'applied',
			url: typeof invoice === 'object' && pending ? (invoice?.hosted_invoice_url ?? null) : null,
		}
	}

	/** @description Makes the change at Stripe. */
	async function applied(
		context: Current,
		change: ChangeInput['change'],
		price: string | null,
		quote: { readonly at: number; readonly amount: number; readonly key: string },
	): Promise<ChangeOutcome> {
		if (change.kind === 'cancel') {
			await stripe.subscriptions.update(
				context.sub.id,
				{ cancel_at_period_end: true },
				{ idempotencyKey: quote.key },
			)
			return { status: 'scheduled', url: null }
		}
		if (price === null) {
			throw new ChangeUnavailableError('The quoted price is no longer available.')
		}
		if (change.timing === 'renewal') {
			await scheduleDowngrade(stripe, context, price, quote.key)
			return { status: 'scheduled', url: null }
		}
		return immediate(context, price, quote.at, quote.amount, quote.key)
	}

	return {
		price: async ({ payload, subscription, change, at }) => {
			const context = await current(stripe, catalog, payload, subscription)
			available(context)
			const time = Math.floor(at.getTime() / 1000)
			const price = await targetPrice(context, change)
			const invoice =
				change.timing === 'immediate' && price !== null
					? await prorated(stripe, context, price, time)
					: null
			return {
				currency: context.item.price.currency,
				amountDue: invoice?.amount_due ?? 0,
				period: {
					start: new Date(context.item.current_period_start * 1000),
					end: new Date(context.item.current_period_end * 1000),
				},
				binding: { source: context.item.price.id, price, end: context.item.current_period_end },
			}
		},
		apply: async ({ payload, subscription, change, pricedAt, amountDue, key, ...quote }) => {
			const context = await current(stripe, catalog, payload, subscription)
			const bound = binding.parse(quote.binding)
			if (bound.source !== context.item.price.id || bound.end !== context.item.current_period_end) {
				throw new ChangeUnavailableError('The subscription changed. Request a new preview.')
			}
			available(context, change.timing === 'renewal' && change.kind !== 'cancel')
			const outcome = await applied(context, change, bound.price, {
				at: Math.floor(pricedAt.getTime() / 1000),
				amount: amountDue,
				key,
			})
			await sync(payload, context.sub.id)
			return outcome
		},
		undo: async ({ payload, subscription }) => {
			const { sub } = await current(stripe, catalog, payload, subscription)
			const schedule = scheduleOf(sub)
			if (schedule !== undefined) {
				await stripe.subscriptionSchedules.release(schedule)
			} else if (sub.cancel_at_period_end) {
				await stripe.subscriptions.update(sub.id, { cancel_at_period_end: false })
			} else if (sub.cancel_at === null) {
				throw new ChangeUnavailableError('There is no scheduled change to undo.')
			} else {
				await stripe.subscriptions.update(sub.id, { cancel_at: '' })
			}
			await sync(payload, sub.id)
		},
	}
}
