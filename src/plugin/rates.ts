/**
 * @description Pricing a pack for checkout: exchange-rate sources for catalogs that convert prices
 * into further currencies, and the quote for a pack on sale in a currency.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import type { GatewayError } from '../gateway/index.js'
import { needsRate, quotePack } from '../index.js'
import type { BillingCatalog, Quote, QuoteError, Rate } from '../index.js'
import { packOnSale } from './packs.js'

/** @description No active pack has the key a payment asked for. */
export interface UnknownPack {
	readonly code: 'UNKNOWN_PACK'
	readonly message: string
}

/** @description Where exchange rates come from when a catalog converts prices. */
export interface RateSource {
	readonly name: string
	/** @description Units of `to` per unit of `from`, both lower-case ISO codes. */
	readonly rate: (input: {
		readonly from: string
		readonly to: string
	}) => Promise<Result<Rate, GatewayError>>
}

/**
 * @description A rate source with fixed rates from the primary currency, such as rates an operator
 * reviews and publishes daily. Missing pairs are unavailable.
 */
export function fixedRates(name: string, rates: Readonly<Record<string, number>>): RateSource {
	return {
		name,
		rate: async ({ to }) => {
			const value = rates[to]
			return value === undefined
				? err({
						code: 'PROVIDER_UNAVAILABLE' as const,
						provider: name,
						message: `No ${to.toUpperCase()} rate is published.`,
					})
				: ok({ value, source: name })
		},
	}
}

/**
 * @description Quotes a pack on sale in a currency, asking the rate source only when the pack has no
 * price point there and the catalog converts. An unknown or archived pack is `UNKNOWN_PACK`; a
 * missing or failing rate source quotes as `RATE_UNAVAILABLE`.
 */
export async function quoteIn(
	payload: Payload,
	catalog: BillingCatalog,
	rates: RateSource | undefined,
	input: { readonly pack: string; readonly currency: string },
): Promise<Result<Quote, QuoteError | UnknownPack>> {
	const pack = await packOnSale(payload, catalog, input.pack)
	if (pack === undefined) {
		return err({ code: 'UNKNOWN_PACK', message: 'That credit pack is not on sale.' })
	}
	const rate =
		needsRate(pack, input.currency) && rates !== undefined
			? await rates.rate({ from: catalog.currency, to: input.currency })
			: undefined
	return quotePack(catalog, {
		pack,
		currency: input.currency,
		...(rate?.ok === true ? { rate: rate.value } : {}),
	})
}
