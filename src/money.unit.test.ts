/**
 * @description Behavior tests for currency codes and for quoting credit packs in the currencies a
 * catalog sells.
 */

import { invariant } from '@tenets/invariant'
import { describe, expect, it } from 'vitest'

import { defineBilling } from './catalog.js'
import { currencyCode, minorDigits, quotePack, refundFraction } from './money.js'
import { parseCreditPack } from './packs.js'

const base = {
	accounts: ['personal' as const],
	creditTypes: {
		paid: { label: 'Coins', priority: 2 },
		bonus: { label: 'Bonus', priority: 1, expiresAfterDays: 30 },
	},
	bonusCreditType: 'bonus',
	currency: 'usd',
	currencies: ['ngn', 'jpy'],
	id: 'money',
	meters: {},
	plans: { free: { grants: {}, label: 'Free', limits: {} } },
}
const explicitOnly = defineBilling(base)
const converting = defineBilling({ ...base, conversion: { round: 'major' } })
const rate = (value: number) => ({ value, source: 'test-rates' })

/** @description A pack parsed under the test catalog's rules. */
function pack(input: Record<string, unknown>) {
	const parsed = parseCreditPack(explicitOnly, input)
	invariant(parsed.ok, 'The test pack is valid.')
	return parsed.value
}
const coins = pack({
	key: 'coins',
	label: 'Coins',
	price: 499,
	prices: { ngn: 750_000 },
	credits: 100,
	bonus: 20,
})
const chest = pack({ key: 'chest', label: 'Chest', price: 1999, credits: 500 })

describe('quotePack', () => {
	it('should use an explicit price point and snapshot the pack’s paid and bonus grants', () => {
		// Given: a 100 + 20 bonus pack priced at ₦7,500.00
		// When: it is quoted in NGN
		const quote = quotePack(explicitOnly, { pack: coins, currency: 'ngn' })
		// Then: the explicit price wins and the primary amount is kept for reporting
		expect(quote).toStrictEqual({
			ok: true,
			value: {
				pack: 'coins',
				label: 'Coins',
				currency: 'ngn',
				amount: 750_000,
				amountInPrimary: 499,
				rate: null,
				priceSource: 'catalog',
				grants: { paid: 100, bonus: 20 },
				credits: 120,
			},
		})
	})

	it('should refuse a currency without a price point when the catalog does not convert', () => {
		// Given: a pack with no NGN price and no conversion
		// When: it is quoted in NGN
		// Then: it is refused naming the pack and currency
		expect(quotePack(explicitOnly, { pack: chest, currency: 'ngn' })).toStrictEqual({
			ok: false,
			error: { code: 'UNSUPPORTED_CURRENCY', message: 'Chest has no price in NGN.' },
		})
	})

	it('should refuse a currency the catalog does not sell', () => {
		// Given: a catalog selling USD, NGN and JPY
		// When: EUR is quoted
		// Then: it is refused
		expect(quotePack(converting, { pack: chest, currency: 'eur', rate: rate(1) })).toMatchObject({
			error: { code: 'UNSUPPORTED_CURRENCY' },
		})
	})

	it('should convert the primary price and round up to a whole unit', () => {
		// Given: $19.99 and 1,523.4 naira to the dollar
		// When: the chest is quoted in NGN
		const quote = quotePack(converting, { pack: chest, currency: 'ngn', rate: rate(1523.4) })
		// Then: ₦30,452.77 rounds up to ₦30,453.00 and the rate is recorded
		expect(quote).toMatchObject({
			ok: true,
			value: { amount: 3_045_300, amountInPrimary: 1999, rate: 1523.4, priceSource: 'test-rates' },
		})
	})

	it('should respect a currency without minor units', () => {
		// Given: $19.99 and 150.2 yen to the dollar
		// When: the chest is quoted in JPY
		const quote = quotePack(converting, { pack: chest, currency: 'jpy', rate: rate(150.2) })
		// Then: ¥3,002.498 rounds up to ¥3,003
		expect(quote).toMatchObject({ ok: true, value: { amount: 3003 } })
		expect(minorDigits('jpy')).toBe(0)
	})

	it('should refuse conversion without a usable rate', () => {
		// Given: a converting catalog
		// When: the chest is quoted in NGN without a rate
		// Then: prices are unavailable rather than guessed
		expect(quotePack(converting, { pack: chest, currency: 'ngn' })).toMatchObject({
			error: { code: 'RATE_UNAVAILABLE' },
		})
	})
})

describe('refundFraction', () => {
	it('should give the refunded share, bounded to the whole payment', () => {
		// Given: a ₦7,500 payment
		// When: ₦2,500, then more than paid, are refunded
		// Then: a third, then the whole payment
		expect(refundFraction(250_000, 750_000)).toBeCloseTo(1 / 3)
		expect(refundFraction(900_000, 750_000)).toBe(1)
	})
})

describe('currencyCode', () => {
	it('should accept an ISO code in any case and store it in lower case', () => {
		// Given: the same currency as a provider, an admin and a catalog might write it
		const written = ['USD', ' usd ', 'usd', 'Ngn']
		// When: each is parsed
		const stored = written.map((code) => currencyCode.parse(code))
		// Then: billing keeps one form
		expect(stored).toStrictEqual(['usd', 'usd', 'usd', 'ngn'])
	})

	it('should refuse anything but three letters', () => {
		// Given: codes too short, too long or not letters
		const invalid = ['us', 'usd1', 'u$d', '']
		// When: each is parsed
		const parsed = invalid.map((code) => currencyCode.safeParse(code).success)
		// Then: none is a currency
		expect(parsed).toStrictEqual([false, false, false, false])
	})
})

describe('a catalog', () => {
	it('should take its currencies in any case', () => {
		// Given: a catalog written with upper-case codes
		const catalog = defineBilling({ ...base, currency: 'USD', currencies: ['NGN'] })
		// When: a pack prices itself in upper case too
		const priced = parseCreditPack(catalog, {
			key: 'coins',
			label: 'Coins',
			credits: 100,
			price: 500,
			prices: { NGN: 750_000 },
		})
		// Then: both sell in their stored form
		expect([catalog.currency, catalog.currencies]).toStrictEqual(['usd', ['usd', 'ngn']])
		invariant(priced.ok, 'The pack fits the catalog.')
		expect(priced.value.prices).toStrictEqual({ ngn: 750_000, usd: 500 })
	})
})
