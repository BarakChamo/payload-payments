/** @description Behavior tests for the price and pack labels a storefront or app shows. */

import { describe, expect, it } from 'vitest'

import { creditsPerPeriodLabel, packLotsLabel, planPriceLabel, priceLabel } from './labels.js'

const pro = { label: 'Pro', price: { monthly: 900, annual: 9000 } }

describe('planPriceLabel', () => {
	it('should name the plan with its price for the interval', () => {
		// Given / When: Pro labelled monthly and annually
		const labels = [false, true].map((annual) => planPriceLabel(pro, { annual, currency: 'usd' }))
		// Then: each shows the price per its interval
		expect(labels).toStrictEqual(['Pro · $9.00/month', 'Pro · $90.00/year'])
	})

	it('should say a plan is monthly only when it has no annual price', () => {
		// Given / When: a plan without an annual price, labelled annually
		const label = planPriceLabel(
			{ label: 'Lite', price: { monthly: 500 } },
			{ annual: true, currency: 'usd' },
		)
		// Then: it says so
		expect(label).toBe('Lite · monthly only')
	})

	it('should show only the label of a plan without a price', () => {
		// Given / When / Then: a free plan shows its label alone
		expect(planPriceLabel({ label: 'Free', price: null }, { annual: false, currency: 'usd' })).toBe(
			'Free',
		)
	})

	it('should take its words from the labels bag', () => {
		// Given / When: the words in Spanish
		const labels = { month: 'mes', year: 'año', monthlyOnly: 'solo mensual' }
		const monthly = planPriceLabel(pro, { annual: false, currency: 'usd', labels })
		const only = planPriceLabel(
			{ label: 'Lite', price: { monthly: 500 } },
			{ annual: true, currency: 'usd', labels },
		)
		// Then: the words change and the shape stays
		expect([monthly, only]).toStrictEqual(['Pro · $9.00/mes', 'Lite · solo mensual'])
	})
})

describe('packLotsLabel', () => {
	it('should list each lot, saying how long expiring lots last', () => {
		// Given: a pack of 100 credits and 50 bonus credits that last 30 days
		const pack = {
			grants: [
				{ label: 'credits', credits: 100, expiresAfterDays: null },
				{ label: 'bonus', credits: 50, expiresAfterDays: 30 },
			],
		}
		// When / Then: both lots show, in brackets
		expect(packLotsLabel(pack)).toBe(' (100 credits + 50 bonus, 30-day)')
	})

	it('should show nothing for a pack of one lot that never expires', () => {
		// Given / When / Then: a single non-expiring lot needs no breakdown
		expect(
			packLotsLabel({ grants: [{ label: 'credits', credits: 100, expiresAfterDays: null }] }),
		).toBe('')
	})

	it('should still show a single lot that expires', () => {
		// Given / When / Then: the expiry is worth saying
		expect(packLotsLabel({ grants: [{ label: 'bonus', credits: 20, expiresAfterDays: 7 }] })).toBe(
			' (20 bonus, 7-day)',
		)
	})
})

describe('priceLabel and creditsPerPeriodLabel', () => {
	it('should show a price and a credit grant per period', () => {
		// Given / When / Then: nine dollars a month, and 500 credits a month
		expect([priceLabel(900, 'usd'), creditsPerPeriodLabel(500)]).toStrictEqual([
			'$9.00/month',
			'· 500 credits/month',
		])
	})

	it('should label a year and translated words', () => {
		// Given / When / Then: a yearly price, and credits per mes
		expect([
			priceLabel(9000, 'usd', { interval: 'year' }),
			creditsPerPeriodLabel(500, { labels: { credits: 'créditos', month: 'mes' } }),
		]).toStrictEqual(['$90.00/year', '· 500 créditos/mes'])
	})
})
