/** @description Behavior tests for what a storefront shows from the public account snapshot. */

import { describe, expect, it } from 'vitest'

import { formatMoney, packContents, packPrice, sellingCurrencies } from './storefront.js'

const snapshot = {
	catalog: { currency: 'usd', currencies: ['usd', 'ngn', 'jpy'], converts: false },
	providers: [{ currencies: ['ngn'] }, { currencies: ['usd'] }],
}

describe('sellingCurrencies', () => {
	it('should list only the currencies some provider sells in, primary first', () => {
		// Given: providers selling NGN and USD, and a catalog that also lists JPY
		// When: the storefront asks what it can sell in
		// Then: JPY is left out because no provider charges in it
		expect(sellingCurrencies(snapshot)).toStrictEqual(['usd', 'ngn'])
	})

	it('should sell in every catalog currency through a provider that accepts any', () => {
		// Given: one provider with no currency list, such as Stripe
		const anyCurrency = { ...snapshot, providers: [{ currencies: [] }] }
		// When / Then: every catalog currency is sellable
		expect(sellingCurrencies(anyCurrency)).toStrictEqual(['usd', 'ngn', 'jpy'])
	})

	it('should sell nothing when no provider sells packs', () => {
		// Given: a snapshot without providers, as when payments are not configured
		const none = { catalog: { currency: 'usd' } }
		// When / Then: the storefront hides packs
		expect(sellingCurrencies(none)).toStrictEqual([])
	})
})

describe('packPrice', () => {
	const pack = { price: 499, prices: { usd: 499, ngn: 750_000 } }

	it('should price a pack at its explicit point in each currency', () => {
		// Given: a pack priced in USD and NGN
		// When: the storefront prices it in each
		// Then: each explicit amount is used
		expect(packPrice(snapshot, pack, 'usd')).toStrictEqual({ kind: 'fixed', amount: 499 })
		expect(packPrice(snapshot, pack, 'ngn')).toStrictEqual({ kind: 'fixed', amount: 750_000 })
	})

	it('should leave a currency without a price point unsold unless the catalog converts', () => {
		// Given: a pack without a JPY price, in a catalog that does and one that does not convert
		const converting = { ...snapshot, catalog: { ...snapshot.catalog, converts: true } }
		// When: each prices it in JPY
		// Then: the converting catalog prices it at checkout and the other does not sell it
		expect(packPrice(snapshot, pack, 'jpy')).toBeUndefined()
		expect(packPrice(converting, pack, 'jpy')).toStrictEqual({ kind: 'converted' })
	})
})

describe('formatMoney', () => {
	it('should read amounts in each currency’s own minor units', () => {
		// Given: 499 US cents and 500 yen, which has no minor unit
		// When: each is formatted in English
		// Then: cents divide by 100 and yen are whole
		expect(formatMoney(499, 'usd', 'en-US')).toBe('$4.99')
		expect(formatMoney(500, 'jpy', 'en-US')).toBe('¥500')
	})
})

describe('packContents', () => {
	it('should list each lot a pack issues and when expiring lots lapse', () => {
		// Given: 1,500 credits that never expire and 250 bonus credits that last 90 days
		const grants = [
			{ label: 'Credits', credits: 1500, expiresAfterDays: null },
			{ label: 'Bonus credits', credits: 250, expiresAfterDays: 90 },
		]
		// When: they are described in English
		// Then: both lots read in order, the bonus with its expiry
		expect(packContents(grants, 'en-US')).toBe(
			'1,500 Credits + 250 Bonus credits (expire after 90 days)',
		)
	})
})
