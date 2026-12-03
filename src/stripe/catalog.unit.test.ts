/** @description Behavior tests for the catalog's Stripe shape and the sync plan. */

import { describe, expect, it } from 'vitest'

import { defineBilling } from '../catalog.js'
import { desiredStripeCatalog, planStripeChanges } from './catalog.js'

const input = {
	currency: 'usd',
	accounts: ['personal' as const],
	id: 'sample',
	meters: {
		render: { credits: 5, label: 'Renders', unit: 'video' },
		token: { credits: 0.001, label: 'Tokens', overage: { unitAmount: 0.0002 }, unit: 'token' },
	},
	plans: {
		free: { grants: { credits: 50 }, label: 'Free', limits: {} },
		pro: {
			grants: { credits: 500 },
			label: 'Pro',
			limits: {},
			price: { annual: 20_000, monthly: 2000 },
		},
	},
}
const catalog = defineBilling(input)

const desired = desiredStripeCatalog(catalog)

describe('desiredStripeCatalog', () => {
	it('should price paid plans and overage meters but not the free plan or credit packs', () => {
		// Given: a free plan, a paid plan with two intervals, one overage meter
		// When: the Stripe shape is derived
		// Then: every price has a stable lookup key and only the overage meter gets a Stripe meter
		expect(desired.prices.map((price) => price.lookupKey)).toStrictEqual([
			'sample_plan_pro_month',
			'sample_plan_pro_year',
			'sample_overage_token',
		])
		expect(desired.meters).toStrictEqual([{ displayName: 'Tokens', eventName: 'sample_token' }])
	})
})

describe('planStripeChanges', () => {
	it('should plan every write against an empty account', () => {
		// Given: a Stripe account with nothing in it
		const empty = {
			meterEvents: new Set<string>(),
			prices: new Map<string, string>(),
			products: new Set<string>(),
		}
		// When: the sync is planned
		const plan = planStripeChanges(desired, empty)
		// Then: it creates one meter, two products and three prices, replacing none
		expect([plan.meters.length, plan.products.length, plan.prices.length]).toStrictEqual([1, 2, 3])
		expect(plan.prices.some((price) => price.replaces)).toBe(false)
	})

	it('should plan nothing when Stripe already matches', () => {
		// Given: an account holding exactly the catalog
		const existing = {
			meterEvents: new Set(['sample_token']),
			prices: new Map(desired.prices.map((price) => [price.lookupKey, price.unitAmount])),
			products: new Set(desired.prices.map((price) => price.product.id)),
		}
		// When: the sync is planned again
		// Then: there is nothing to write
		expect(planStripeChanges(desired, existing)).toStrictEqual({
			meters: [],
			prices: [],
			products: [],
		})
	})

	it('should move a changed price to a new price under the same lookup key', () => {
		// Given: the monthly price changed from 1500 to 2000
		const existing = {
			meterEvents: new Set(['sample_token']),
			prices: new Map([
				...desired.prices.map((price) => [price.lookupKey, price.unitAmount] as const),
				['sample_plan_pro_month', '1500'] as const,
			]),
			products: new Set(desired.prices.map((price) => price.product.id)),
		}
		// When: the sync is planned
		const plan = planStripeChanges(desired, existing)
		// Then: one replacement price is created
		expect(plan.prices.map((price) => [price.lookupKey, price.replaces])).toStrictEqual([
			['sample_plan_pro_month', true],
		])
	})
})
