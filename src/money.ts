/**
 * @description What a credit pack costs in a currency. Credits are the only unit of value: a quote
 * changes what the buyer pays, never what they get. An explicit price point in the currency wins;
 * otherwise, when the catalog allows conversion, the primary price converts at a rate the caller
 * supplies and rounds up. A payment snapshots its quote, so a later rate or catalog change cannot
 * alter what a confirmed payment grants.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import { z } from 'zod'

import type { BillingCatalog } from './catalog.js'
import type { CreditPack } from './catalog-types.js'

/**
 * @description A currency as billing stores it: the ISO code in lower case. Input may be in any
 * case, as ISO 4217 writes codes in upper case and most providers send them so.
 */
export function normalizeCurrency(code: string): string {
	return code.trim().toLowerCase()
}

/** @description A currency code from any input, in any case, stored in lower case. */
export const currencyCode = z
	.string()
	.transform(normalizeCurrency)
	.pipe(z.string().regex(/^[a-z]{3}$/u, 'currency is a three-letter ISO code'))

/** @description An exchange rate: units of the target currency per unit of the primary one. */
export interface Rate {
	readonly value: number
	/** @description Where the rate came from, recorded on the payment for reporting. */
	readonly source: string
}

/** @description A pack's price in one currency, and what it grants. */
export interface Quote {
	readonly pack: string
	readonly label: string
	readonly currency: string
	/** @description In the currency's minor units. */
	readonly amount: number
	/** @description The same purchase in the primary currency's minor units, for reporting. */
	readonly amountInPrimary: number
	readonly rate: number | null
	/** @description `catalog` for an explicit price point, otherwise the rate's source. */
	readonly priceSource: string
	readonly grants: Readonly<Record<string, number>>
	/** @description Every credit the purchase issues: paid and bonus together. */
	readonly credits: number
}

/** @description Why a pack cannot be quoted. */
export interface QuoteError {
	readonly code: 'UNSUPPORTED_CURRENCY' | 'RATE_UNAVAILABLE'
	readonly message: string
}

/** @description Decimal places of a currency's minor unit (2 for USD, 0 for JPY). */
export function minorDigits(currency: string): number {
	return (
		new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
			.maximumFractionDigits ?? 2
	)
}

/** @description Whether a currency needs a rate to quote the pack in. */
export function needsRate(pack: CreditPack, currency: string): boolean {
	return pack.prices[currency] === undefined
}

/** @description Quotes a pack in a currency the catalog sells. */
export function quotePack(
	catalog: BillingCatalog,
	input: { readonly pack: CreditPack; readonly currency: string; readonly rate?: Rate | undefined },
): Result<Quote, QuoteError> {
	const { pack } = input
	if (!catalog.currencies.includes(input.currency)) {
		return err({
			code: 'UNSUPPORTED_CURRENCY',
			message: `Credits are not sold in ${input.currency.toUpperCase()}.`,
		})
	}
	const base = {
		pack: pack.key,
		label: pack.label,
		currency: input.currency,
		amountInPrimary: pack.price,
		grants: pack.grants,
		credits: pack.credits,
	}
	const explicit = pack.prices[input.currency]
	if (explicit !== undefined) {
		return ok({ ...base, amount: explicit, rate: null, priceSource: 'catalog' })
	}
	if (catalog.conversion === undefined) {
		return err({
			code: 'UNSUPPORTED_CURRENCY',
			message: `${pack.label} has no price in ${input.currency.toUpperCase()}.`,
		})
	}
	if (input.rate === undefined || !(input.rate.value > 0)) {
		return err({ code: 'RATE_UNAVAILABLE', message: 'Prices in that currency are unavailable.' })
	}
	const from = 10 ** minorDigits(catalog.currency)
	const to = 10 ** minorDigits(input.currency)
	const exact = (pack.price / from) * input.rate.value * to
	// Round up for the seller, absorbing float noise first.
	const settled = Math.round(exact * 1e6) / 1e6
	const step = catalog.conversion.round === 'major' ? to : 1
	return ok({
		...base,
		amount: Math.ceil(settled / step) * step,
		rate: input.rate.value,
		priceSource: input.rate.source,
	})
}

/** @description The share of a payment a refund returns, from minor-unit amounts. */
export function refundFraction(refunded: number, paid: number): number {
	return paid <= 0 ? 0 : Math.min(1, Math.max(0, refunded / paid))
}
