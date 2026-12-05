/**
 * @description The short price and pack labels storefronts and apps show next to a plan or pack,
 * such as `Pro · $9.00/month` or ` (100 credits + 50 bonus, 30-day)`. Pure functions over the
 * wire shapes, safe in a browser. The words come from a labels bag, so an app can translate them;
 * calls to action (`Review …`, `Invitation only`) stay the app's own strings.
 */

import { formatMoney } from './storefront.js'
import type { StorefrontGrant } from './storefront.js'

/** @description The words labels use; each defaults to its English. */
export interface LabelWords {
	readonly month?: string
	readonly year?: string
	readonly monthlyOnly?: string
	readonly day?: string
	readonly credits?: string
}

const ENGLISH = {
	month: 'month',
	year: 'year',
	monthlyOnly: 'monthly only',
	day: 'day',
	credits: 'credits',
} satisfies Required<LabelWords>

const words = (labels: LabelWords | undefined) => ({ ...ENGLISH, ...labels })

/** @description A billing interval. */
export type Interval = 'month' | 'year'

/** @description A plan as the catalog snapshot lists it: its label and prices in minor units. */
export interface PricedPlan {
	readonly label: string
	readonly price: { readonly monthly: number; readonly annual?: number | undefined } | null
}

/** @description An amount per interval, such as `$9.00/month`. */
export function priceLabel(
	amount: number,
	currency: string,
	options: {
		readonly interval?: Interval
		readonly labels?: LabelWords
		readonly locale?: string
	} = {},
): string {
	const word = words(options.labels)[options.interval ?? 'month']
	return `${formatMoney(amount, currency, options.locale)}/${word}`
}

/**
 * @description A plan with its price for the interval: `Pro · $9.00/month`, `Pro · monthly only`
 * when it has no annual price, or just `Pro` when it has no price.
 */
export function planPriceLabel(
	plan: PricedPlan,
	options: {
		readonly annual: boolean
		readonly currency: string
		readonly labels?: LabelWords
		readonly locale?: string
	},
): string {
	if (plan.price === null) {
		return plan.label
	}
	const amount = options.annual ? plan.price.annual : plan.price.monthly
	if (amount === undefined) {
		return `${plan.label} · ${words(options.labels).monthlyOnly}`
	}
	return `${plan.label} · ${priceLabel(amount, options.currency, {
		interval: options.annual ? 'year' : 'month',
		...(options.labels === undefined ? {} : { labels: options.labels }),
		...(options.locale === undefined ? {} : { locale: options.locale }),
	})}`
}

/**
 * @description The lots a pack issues, in brackets after its name: ` (100 credits + 50 bonus,
 * 30-day)`. A pack of one lot that never expires needs none, so it is `''`.
 */
export function packLotsLabel(
	pack: { readonly grants: readonly StorefrontGrant[] },
	options: { readonly labels?: LabelWords } = {},
): string {
	const [only] = pack.grants
	if (pack.grants.length === 1 && only?.expiresAfterDays === null) {
		return ''
	}
	const day = words(options.labels).day
	const lots = pack.grants.map((grant) =>
		grant.expiresAfterDays === null
			? `${String(grant.credits)} ${grant.label}`
			: `${String(grant.credits)} ${grant.label}, ${String(grant.expiresAfterDays)}-${day}`,
	)
	return lots.length === 0 ? '' : ` (${lots.join(' + ')})`
}

/** @description A plan's credit grant per interval, such as `· 500 credits/month`. */
export function creditsPerPeriodLabel(
	credits: number,
	options: { readonly interval?: Interval; readonly labels?: LabelWords } = {},
): string {
	const bag = words(options.labels)
	return `· ${String(credits)} ${bag.credits}/${bag[options.interval ?? 'month']}`
}
