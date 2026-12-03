/**
 * @description Behavior tests for checking credit packs against a catalog's rules, in both forms a
 * pack states its credits: the paid + bonus shorthand and explicit grants by credit type.
 */

import { invariant } from '@tenets/invariant'
import { describe, expect, it } from 'vitest'

import { defineBilling } from './catalog.js'
import { parseCreditPack } from './packs.js'

const plainInput = {
	accounts: ['personal' as const],
	currency: 'usd',
	currencies: ['ngn'],
	id: 'packs',
	meters: {},
	plans: { free: { grants: {}, label: 'Free', limits: {} } },
}
const catalog = defineBilling({
	...plainInput,
	creditTypes: {
		paid: { label: 'Credits', priority: 1 },
		bonus: { label: 'Bonus credits', priority: 0, expiresAfterDays: 30 },
		gems: { label: 'Gems', priority: 2 },
	},
	defaultCreditType: 'paid',
	bonusCreditType: 'bonus',
})
const boost = { key: 'boost', label: '250 credits', credits: 250, price: 500 }

describe('parseCreditPack', () => {
	it('should issue paid credits as the default type and a bonus as the bonus type', () => {
		// Given: a 250 + 50 bonus pack priced in USD and NGN
		// When: it is parsed
		const parsed = parseCreditPack(catalog, { ...boost, bonus: 50, prices: { ngn: 750_000 } })
		// Then: it grants both types and lists every price point, the primary one included
		expect(parsed).toStrictEqual({
			ok: true,
			value: {
				key: 'boost',
				label: '250 credits',
				credits: 300,
				price: 500,
				prices: { ngn: 750_000, usd: 500 },
				grants: { paid: 250, bonus: 50 },
				sortOrder: 0,
			},
		})
	})

	it('should grant only paid credits when the bonus is zero or missing', () => {
		// Given: packs without a bonus and with a zero bonus
		// When: each is parsed
		// Then: neither issues a bonus lot
		expect(parseCreditPack(catalog, boost)).toMatchObject({
			ok: true,
			value: { credits: 250, grants: { paid: 250 } },
		})
		expect(parseCreditPack(catalog, { ...boost, bonus: 0 })).toMatchObject({
			value: { grants: { paid: 250 } },
		})
	})

	it('should refuse a bonus when the catalog declares no bonus type', () => {
		// Given: a catalog with only the implicit credit type
		const plain = defineBilling(plainInput)
		// When: a pack with a bonus is parsed
		// Then: it is refused naming the rule
		expect(parseCreditPack(plain, { ...boost, bonus: 50 })).toStrictEqual({
			ok: false,
			error: { code: 'INVALID_PACK', message: 'this catalog issues no bonus credits' },
		})
	})

	it('should refuse a price in an unsold currency, or a primary price point that disagrees', () => {
		// Given: price points in EUR (not sold) and in USD, the primary currency, differing from `price`
		// When: the pack is parsed
		// Then: both are named
		expect(parseCreditPack(catalog, { ...boost, prices: { eur: 450, usd: 450 } })).toStrictEqual({
			ok: false,
			error: {
				code: 'INVALID_PACK',
				message: 'eur is not a currency of this catalog; the usd price must equal price',
			},
		})
	})

	it('should refuse fractional credits when the catalog uses whole credits', () => {
		// Given: a whole-credit catalog
		const whole = defineBilling({ ...plainInput, integerCredits: true })
		// When: a pack of 2.5 credits is parsed
		// Then: it is refused
		expect(parseCreditPack(whole, { ...boost, credits: 2.5 })).toMatchObject({
			error: { message: 'this catalog uses whole credits' },
		})
	})

	it('should refuse more decimal places than the catalog stores', () => {
		// Given: a catalog storing six decimal places
		// When: a pack with a seven-place bonus is parsed
		// Then: it is refused, so a sale can never fail to issue its credits
		expect(parseCreditPack(catalog, { ...boost, bonus: 1.0000001 })).toMatchObject({
			error: { message: 'credits have at most six decimal places' },
		})
	})

	it('should refuse a malformed pack, naming each field', () => {
		// Given: a pack with an invalid key, no paid credits and a fractional price
		// When: it is parsed
		const parsed = parseCreditPack(catalog, { ...boost, key: 'Boost', credits: 0, price: 4.5 })
		// Then: every field is named
		invariant(!parsed.ok, 'A malformed pack is refused.')
		expect(parsed.error.message).toMatch(/^key: .*; credits: .*; price: /u)
	})

	it('should issue any mix of the catalog’s credit types from explicit grants', () => {
		// Given: a bundle of credits and gems at storefront position 3
		const bundle = { key: 'bundle', label: 'Bundle', grants: { paid: 100, gems: 5 }, price: 900 }
		// When: it is parsed
		// Then: it issues one lot per type, totals them, and keeps its position
		expect(parseCreditPack(catalog, { ...bundle, sortOrder: 3 })).toMatchObject({
			ok: true,
			value: { credits: 105, grants: { paid: 100, gems: 5 }, sortOrder: 3 },
		})
	})

	it('should parse a parsed pack again unchanged', () => {
		// Given: a pack already parsed, which carries both its total and its grants
		const parsed = parseCreditPack(catalog, { ...boost, bonus: 50 })
		invariant(parsed.ok, 'The boost pack parses.')
		// When: it is parsed again, as redefining a catalog does with its code packs
		// Then: the result is the same pack
		expect(parseCreditPack(catalog, parsed.value)).toStrictEqual(parsed)
	})

	it('should refuse grants that name an unknown type, are empty, or disagree with the shorthand', () => {
		// Given: grants of an undeclared type, no grants at all, and grants beside a bonus and a
		// Credits total that does not match them
		const unknown = { key: 'odd', label: 'Odd', grants: { gold: 5 }, price: 100 }
		const empty = { ...unknown, grants: {} }
		const mixed = { ...unknown, grants: { paid: 10 }, credits: 12, bonus: 2 }
		// When: each is parsed
		// Then: each problem is named
		expect(parseCreditPack(catalog, unknown)).toMatchObject({
			error: { message: 'grants: gold is not a credit type of this catalog' },
		})
		expect(parseCreditPack(catalog, empty)).toMatchObject({
			error: { message: 'grants: a pack issues at least one credit type' },
		})
		expect(parseCreditPack(catalog, mixed)).toMatchObject({
			error: {
				message:
					'state a bonus or grants, not both; credits must equal the total of grants when both are stated',
			},
		})
	})

	it('should refuse a pack that states no credits at all', () => {
		// Given: a pack with a price but neither credits nor grants
		const { credits: _credits, ...priceOnly } = boost
		// When / Then: it is refused naming the missing amount
		expect(parseCreditPack(catalog, priceOnly)).toMatchObject({
			error: { message: 'credits: a pack issues credits or grants' },
		})
	})
})
