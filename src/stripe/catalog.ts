/**
 * @description The catalog's shape in Stripe: one product per plan and billed meter, prices found by
 * lookup key, and one Stripe meter per overage meter. Credit packs have no Stripe objects: their
 * checkout charges the payment's quote inline. `syncStripeCatalog` makes Stripe
 * match the catalog. It creates what is missing and moves a changed price's lookup key to a new
 * price, but never deletes or archives anything, so existing subscriptions keep their price. Every
 * price is tax-exclusive, so Stripe Tax adds tax on top of it: a price with no tax behavior is
 * marked so in place, and a tax-inclusive one, which Stripe cannot change, is replaced.
 */

import { Stripe } from 'stripe'

import { keysOf } from '../catalog.js'
import type { BillingCatalog } from '../catalog.js'
import { syncPortalConfiguration } from './portal.js'
import type { StripePortalOptions } from './portal.js'

type Interval = 'month' | 'year'

/** @description Lookup key of a plan's recurring price. */
export function planLookupKey(catalog: BillingCatalog, plan: string, interval: Interval): string {
	return `${catalog.id}_plan_${plan}_${interval}`
}

/** @description Lookup key of a meter's metered overage price. */
export function overageLookupKey(catalog: BillingCatalog, meter: string): string {
	return `${catalog.id}_overage_${meter}`
}

/** @description The Stripe meter event name a meter's overage is reported under. */
export function meterEventName(catalog: BillingCatalog, meter: string): string {
	return `${catalog.id}_${meter}`
}

/** @description A price the catalog needs. */
export interface DesiredPrice {
	readonly lookupKey: string
	readonly product: { readonly id: string; readonly name: string }
	/** @description Minor units as a decimal string, so fractional overage cents survive. */
	readonly unitAmount: string
	readonly recurring?: { readonly interval: Interval; readonly meterEvent?: string }
}

/** @description What the sync compares: the amount, normalized so `500` and `500.000` match. */
function priceSignature(unitAmount: string): string {
	return String(Number(unitAmount))
}

/** @description A meter the catalog needs. */
export interface DesiredMeter {
	readonly eventName: string
	readonly displayName: string
}

/** @description Everything the catalog needs in Stripe. */
export function desiredStripeCatalog(catalog: BillingCatalog): {
	readonly meters: readonly DesiredMeter[]
	readonly prices: readonly DesiredPrice[]
} {
	const plans = keysOf(catalog.plans).flatMap((key) => {
		const { label, price } = catalog.plans[key] ?? { label: key }
		if (price === undefined) {
			return []
		}
		const product = { id: `${catalog.id}_plan_${key}`, name: label }
		const intervals: readonly [Interval, number | undefined][] = [
			['month', price.monthly],
			['year', price.annual],
		]
		return intervals.flatMap(([interval, amount]) =>
			amount === undefined
				? []
				: [
						{
							lookupKey: planLookupKey(catalog, key, interval),
							product,
							recurring: { interval },
							unitAmount: String(amount),
						},
					],
		)
	})
	const billed = keysOf(catalog.meters).flatMap((key) => {
		const meter = catalog.meters[key]
		return meter?.overage === undefined ? [] : [{ key, label: meter.label, overage: meter.overage }]
	})
	return {
		meters: billed.map(({ key, label }) => ({
			displayName: label,
			eventName: meterEventName(catalog, key),
		})),
		prices: [
			...plans,
			...billed.map(({ key, label, overage }) => ({
				lookupKey: overageLookupKey(catalog, key),
				product: { id: `${catalog.id}_overage_${key}`, name: `${label} overage` },
				recurring: { interval: 'month' as const, meterEvent: meterEventName(catalog, key) },
				unitAmount: String(overage.unitAmount),
			})),
		],
	}
}

/** @description An active price's id and Stripe tax behavior (`unspecified` when it has none). */
export interface ExistingTaxBehavior {
	readonly price: string
	readonly behavior: string | null
}

/** @description What Stripe already holds, reduced to what the sync compares. */
export interface ExistingStripeCatalog {
	readonly meterEvents: ReadonlySet<string>
	readonly products: ReadonlySet<string>
	/** @description Active prices by lookup key, with their `priceSignature`. */
	readonly prices: ReadonlyMap<string, string>
	/** @description Active prices' tax behaviors by lookup key; a price missing here is tax-exclusive. */
	readonly taxBehaviors?: ReadonlyMap<string, ExistingTaxBehavior> | undefined
}

/** @description The writes that bring Stripe in line with the catalog. */
export interface StripeSyncPlan {
	readonly meters: readonly DesiredMeter[]
	readonly products: readonly DesiredPrice['product'][]
	/**
	 * @description New prices; a changed amount, or a tax-inclusive price, takes over the old price's
	 * lookup key.
	 */
	readonly prices: readonly (DesiredPrice & { readonly replaces: boolean })[]
	/** @description Prices at the right amount with no tax behavior, marked tax-exclusive in place. */
	readonly taxExclusive: readonly { readonly lookupKey: string; readonly price: string }[]
	/**
	 * @description The id of the portal configuration the sync created or updated; `null` when the
	 * portal step was skipped. Always `null` from `planStripeChanges`, which makes no writes.
	 */
	readonly portalConfiguration: string | null
}

/** @description Compares desired and existing state; an in-sync catalog plans no writes. */
export function planStripeChanges(
	desired: ReturnType<typeof desiredStripeCatalog>,
	existing: ExistingStripeCatalog,
): StripeSyncPlan {
	const products = new Map(desired.prices.map((price) => [price.product.id, price.product]))
	const kept = desired.prices.filter(
		(price) => existing.prices.get(price.lookupKey) === priceSignature(price.unitAmount),
	)
	// A price the caller reports no tax behavior for is taken as tax-exclusive; null is unspecified.
	const behaviorOf = (lookupKey: string) => {
		const existingTax = existing.taxBehaviors?.get(lookupKey)
		return existingTax === undefined ? 'exclusive' : (existingTax.behavior ?? 'unspecified')
	}
	// Stripe sets a price's tax behavior once, from unspecified: an inclusive price is replaced.
	const inclusive = new Set(
		kept
			.filter((price) => behaviorOf(price.lookupKey) === 'inclusive')
			.map((price) => price.lookupKey),
	)
	return {
		meters: desired.meters.filter((meter) => !existing.meterEvents.has(meter.eventName)),
		products: [...products.values()].filter((product) => !existing.products.has(product.id)),
		prices: desired.prices.flatMap((price) => {
			const current = existing.prices.get(price.lookupKey)
			if (current === priceSignature(price.unitAmount) && !inclusive.has(price.lookupKey)) {
				return []
			}
			return [{ ...price, replaces: current !== undefined }]
		}),
		taxExclusive: kept.flatMap((price) => {
			const existingTax = existing.taxBehaviors?.get(price.lookupKey)
			return existingTax === undefined || behaviorOf(price.lookupKey) !== 'unspecified'
				? []
				: [{ lookupKey: price.lookupKey, price: existingTax.price }]
		}),
		portalConfiguration: null,
	}
}

const chunks = <T>(items: readonly T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
		items.slice(index * size, index * size + size),
	)

async function readExisting(
	stripe: Stripe,
	desired: ReturnType<typeof desiredStripeCatalog>,
): Promise<ExistingStripeCatalog & { readonly meterIds: ReadonlyMap<string, string> }> {
	const meters = await stripe.billing.meters
		.list({ limit: 100, status: 'active' })
		.autoPagingToArray({
			limit: 1000,
		})
	const productIds = [...new Set(desired.prices.map((price) => price.product.id))]
	const productPages = await Promise.all(
		chunks(productIds, 100).map(async (ids) => stripe.products.list({ ids, limit: 100 })),
	)
	// Stripe filters at most ten lookup keys per request.
	const pricePages = await Promise.all(
		chunks(
			desired.prices.map((price) => price.lookupKey),
			10,
		).map(async (keys) =>
			stripe.prices.list({
				active: true,
				limit: 10,
				lookup_keys: keys,
			}),
		),
	)
	const prices = pricePages.flatMap((page) => page.data)
	const keyed = prices.flatMap((price) =>
		price.lookup_key === null ? [] : [{ ...price, lookup_key: price.lookup_key }],
	)
	return {
		meterEvents: new Set(meters.map((meter) => meter.event_name)),
		meterIds: new Map(meters.map((meter) => [meter.event_name, meter.id])),
		prices: new Map(
			keyed.map((price) => [
				price.lookup_key,
				priceSignature(price.unit_amount_decimal?.toString() ?? ''),
			]),
		),
		taxBehaviors: new Map(
			keyed.map((price) => [price.lookup_key, { price: price.id, behavior: price.tax_behavior }]),
		),
		products: new Set(productPages.flatMap((page) => page.data.map((product) => product.id))),
	}
}

/**
 * @description Creates what the catalog needs in Stripe and reports what it wrote. Running it twice
 * writes nothing the second time. Stripe errors propagate: this runs as an operator command, where
 * the SDK's message is the useful answer. It also keeps billing's customer portal configuration
 * (found by its `billing_catalog` metadata, created when missing): `options.portal` is
 * `{ cancellation: 'at_period_end' | 'off' }` (default `'at_period_end'`), or `false` to leave the
 * portal alone.
 */
export async function syncStripeCatalog(
	stripe: Stripe,
	catalog: BillingCatalog,
	options: { readonly portal?: StripePortalOptions | undefined } = {},
): Promise<StripeSyncPlan> {
	const desired = desiredStripeCatalog(catalog)
	const existing = await readExisting(stripe, desired)
	const plan = planStripeChanges(desired, existing)
	const created = await Promise.all(
		plan.meters.map(async (meter) =>
			stripe.billing.meters.create({
				default_aggregation: { formula: 'sum' },
				display_name: meter.displayName,
				event_name: meter.eventName,
			}),
		),
	)
	const meterIds = new Map([
		...existing.meterIds,
		...created.map((meter) => [meter.event_name, meter.id] as const),
	])
	await Promise.all(
		plan.products.map(async (product) =>
			stripe.products.create({ id: product.id, name: product.name }),
		),
	)
	await Promise.all(
		plan.taxExclusive.map(async (price) =>
			stripe.prices.update(price.price, { tax_behavior: 'exclusive' }),
		),
	)
	await Promise.all(
		plan.prices.map(async (price) => {
			const meter =
				price.recurring?.meterEvent === undefined
					? undefined
					: meterIds.get(price.recurring.meterEvent)
			return stripe.prices.create({
				currency: catalog.currency,
				lookup_key: price.lookupKey,
				product: price.product.id,
				tax_behavior: 'exclusive',
				transfer_lookup_key: price.replaces,
				unit_amount_decimal: Stripe.Decimal.from(price.unitAmount),
				...(price.recurring === undefined
					? {}
					: {
							recurring: {
								interval: price.recurring.interval,
								...(meter === undefined ? {} : { meter, usage_type: 'metered' as const }),
							},
						}),
			})
		}),
	)
	const { portal = {} } = options
	const portalConfiguration =
		portal === false
			? null
			: await syncPortalConfiguration(stripe, catalog, portal.cancellation ?? 'at_period_end')
	return { ...plan, portalConfiguration }
}
