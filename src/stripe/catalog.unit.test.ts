/**
 * @description Behavior tests for the catalog's Stripe shape, the sync plan, and the sync's writes
 * against a fake Stripe transport: prices are created tax-exclusive, and a synced price with no tax
 * behavior is marked so in place.
 */

import { describe, expect, it } from 'vitest'

import { defineBilling } from '../catalog.js'
import { desiredStripeCatalog, planStripeChanges, syncStripeCatalog } from './catalog.js'
import { fake, posted, serve } from './stripe-test-support.js'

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
			taxExclusive: [],
			portalConfiguration: null,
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

describe('planStripeChanges and tax behavior', () => {
	const matching = {
		meterEvents: new Set(['sample_token']),
		prices: new Map(desired.prices.map((price) => [price.lookupKey, price.unitAmount])),
		products: new Set(desired.prices.map((price) => price.product.id)),
	}

	it('should mark a price with no tax behavior as tax-exclusive in place', () => {
		// Given: the monthly and annual prices at the right amounts, created before prices stated a
		// tax behavior (Stripe reports it as unspecified or null), and the overage already exclusive
		const existing = {
			...matching,
			taxBehaviors: new Map([
				['sample_plan_pro_month', { price: 'price_month', behavior: 'unspecified' }],
				['sample_plan_pro_year', { price: 'price_year', behavior: null }],
				['sample_overage_token', { price: 'price_token', behavior: 'exclusive' }],
			]),
		}
		// When: the sync is planned
		const plan = planStripeChanges(desired, existing)
		// Then: the monthly and annual prices are marked, and no price is created
		expect([plan.taxExclusive, plan.prices]).toStrictEqual([
			[
				{ lookupKey: 'sample_plan_pro_month', price: 'price_month' },
				{ lookupKey: 'sample_plan_pro_year', price: 'price_year' },
			],
			[],
		])
	})

	it('should replace a tax-inclusive price, whose tax behavior Stripe cannot change', () => {
		// Given: the monthly price at the right amount but with tax included in it
		const existing = {
			...matching,
			taxBehaviors: new Map([
				['sample_plan_pro_month', { price: 'price_month', behavior: 'inclusive' }],
			]),
		}
		// When: the sync is planned
		const plan = planStripeChanges(desired, existing)
		// Then: a tax-exclusive price takes over its lookup key
		expect([
			plan.taxExclusive,
			plan.prices.map((price) => [price.lookupKey, price.replaces]),
		]).toStrictEqual([[], [['sample_plan_pro_month', true]]])
	})
})

describe('syncStripeCatalog', () => {
	it('should create prices tax-exclusive, and mark an existing price with no tax behavior', async () => {
		// Given: Stripe holding the meter, both products and the monthly price with no tax behavior
		const monthly = {
			id: 'price_month',
			lookup_key: 'sample_plan_pro_month',
			unit_amount_decimal: '2000',
			tax_behavior: 'unspecified',
		}
		serve({
			'GET /v1/billing/meters': () => ({
				object: 'list',
				data: [{ id: 'mtr_token', event_name: 'sample_token' }],
				has_more: false,
			}),
			'GET /v1/products': () => ({
				object: 'list',
				data: [{ id: 'sample_plan_pro' }, { id: 'sample_overage_token' }],
				has_more: false,
			}),
			'GET /v1/prices': (call) => ({
				object: 'list',
				data: [monthly].filter((price) => [...call.body.values()].includes(price.lookup_key)),
				has_more: false,
			}),
			'POST /v1/prices': () => ({ id: 'price_new' }),
			'POST /v1/prices/price_month': () => ({ ...monthly, tax_behavior: 'exclusive' }),
		})
		// When: the catalog is synced
		const plan = await syncStripeCatalog(fake, catalog, { portal: false })
		// Then: the annual and overage prices are created tax-exclusive, and the monthly price is
		// marked tax-exclusive rather than replaced
		const bodies = posted().map((body) => Object.fromEntries(body))
		expect(plan.taxExclusive).toStrictEqual([
			{ lookupKey: 'sample_plan_pro_month', price: 'price_month' },
		])
		expect(bodies.filter((body) => body['lookup_key'] !== undefined)).toStrictEqual([
			expect.objectContaining({ lookup_key: 'sample_plan_pro_year', tax_behavior: 'exclusive' }),
			expect.objectContaining({ lookup_key: 'sample_overage_token', tax_behavior: 'exclusive' }),
		])
		expect(bodies).toContainEqual({ tax_behavior: 'exclusive' })
	})
})
