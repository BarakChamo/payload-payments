/**
 * @description What a storefront shows from the public account snapshot: the currencies credit
 * packs can be bought in through the configured providers, each pack's price in one of them, what a
 * pack issues, and money in a currency's own minor units. Pure functions over the wire shape, safe
 * in a browser.
 */

import { minorDigits } from './money.js'

/** @description The parts of `GET /billing/accounts` a storefront reads. */
export interface StorefrontSnapshot {
	readonly catalog: {
		readonly currency: string
		readonly currencies?: readonly string[] | undefined
		readonly converts?: boolean | undefined
	}
	readonly providers?: readonly { readonly currencies: readonly string[] }[] | undefined
}

/** @description A pack as the snapshot lists it. */
export interface StorefrontPack {
	readonly price: number
	readonly prices?: Readonly<Record<string, number>> | undefined
}

/** @description One lot a pack issues, as the snapshot lists it. */
export interface StorefrontGrant {
	readonly label: string
	readonly credits: number
	/** @description Days the lot lasts once issued; null when its credit type never expires. */
	readonly expiresAfterDays: number | null
}

/** @description A pack's price in a currency, or that it is converted when checkout starts. */
export type PackPrice =
	| { readonly kind: 'fixed'; readonly amount: number }
	| { readonly kind: 'converted' }

/**
 * @description The catalog's currencies some provider sells packs in, primary first. Empty when no
 * provider sells packs.
 */
export function sellingCurrencies(snapshot: StorefrontSnapshot): readonly string[] {
	const providers = snapshot.providers ?? []
	const currencies = snapshot.catalog.currencies ?? [snapshot.catalog.currency]
	return currencies.filter((currency) =>
		providers.some(
			(provider) => provider.currencies.length === 0 || provider.currencies.includes(currency),
		),
	)
}

/**
 * @description A pack's price in `currency`: its explicit price point, `converted` when the catalog
 * converts the primary price at checkout, or `undefined` when the pack is not sold there.
 */
export function packPrice(
	snapshot: StorefrontSnapshot,
	pack: StorefrontPack,
	currency: string,
): PackPrice | undefined {
	const explicit =
		currency === snapshot.catalog.currency ? pack.price : (pack.prices?.[currency] ?? undefined)
	if (explicit !== undefined) {
		return { kind: 'fixed', amount: explicit }
	}
	return snapshot.catalog.converts === true ? { kind: 'converted' } : undefined
}

/** @description Formats an amount in `currency`'s minor units (cents, or whole yen). */
export function formatMoney(amount: number, currency: string, locale?: string): string {
	return new Intl.NumberFormat(locale, { currency, style: 'currency' }).format(
		amount / 10 ** minorDigits(currency),
	)
}

/**
 * @description What a pack issues, lot by lot, such as `1,500 Credits + 250 Bonus credits (expire
 * after 90 days)`; expiring lots say when they lapse.
 */
export function packContents(grants: readonly StorefrontGrant[], locale?: string): string {
	return grants
		.map((grant) => {
			const amount = `${grant.credits.toLocaleString(locale)} ${grant.label}`
			return grant.expiresAfterDays === null
				? amount
				: `${amount} (expire after ${String(grant.expiresAfterDays)} days)`
		})
		.join(' + ')
}
