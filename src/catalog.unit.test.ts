/** @description Behavior tests for the catalog contract. */

import { describe, expect, expectTypeOf, it, test } from 'vitest'

import { defineBilling } from './catalog.js'
import type { CatalogInput } from './catalog.js'
import { publicCatalog } from './http.js'
import { planTransition } from './transitions.js'

/** @description Widened input, so a test can express catalogs the types would already refuse. */
const define = (input: CatalogInput<string, string, string>) => defineBilling(input)

const valid = {
	currency: 'usd',
	accounts: ['personal', 'team'],
	id: 'sample',
	meters: { render: { credits: 5, label: 'Renders', unit: 'video' } },
	plans: {
		free: { grants: { credits: 50 }, label: 'Free', limits: { seats: 1 } },
		pro: {
			grants: { credits: 500, render: 10 },
			label: 'Pro',
			limits: { seats: 5 },
			price: { monthly: 2000 },
		},
	},
} satisfies CatalogInput<string, string, string>

describe('defineBilling', () => {
	it('should name the priceless plan as the free plan', () => {
		// Given: a catalog with one free and one paid plan
		// When: it is defined
		// Then: the free plan is the default plan
		expect(define(valid).freePlan).toBe('free')
	})

	it('should reject a catalog with two free plans', () => {
		// Given: two plans without a price
		// When: it is defined
		// Then: it fails naming the rule
		expect(() => define({ ...valid, plans: { ...valid.plans, pro: valid.plans.free } })).toThrow(
			'define exactly one plan without a price',
		)
	})

	it('should reject a grant for a meter the catalog does not define', () => {
		// Given: a plan granting units of an undefined meter
		const plans = { ...valid.plans, free: { ...valid.plans.free, grants: { tokens: 5 } } }
		// When / Then: it fails naming the pool
		expect(() => define({ ...valid, plans })).toThrow('plan free grants unknown pool tokens')
	})

	it('should reject plans whose limits differ', () => {
		// Given: a paid plan that drops a limit the free plan defines
		const plans = { ...valid.plans, pro: { ...valid.plans.pro, limits: { projects: 3 } } }
		// When / Then: it fails naming the plan
		expect(() => define({ ...valid, plans })).toThrow('plan pro must define the same limits')
	})

	it('should reject a plan offered to an account type the catalog does not bill', () => {
		// Given: a personal-only catalog with a team plan
		const plans = { ...valid.plans, pro: { ...valid.plans.pro, accounts: ['team' as const] } }
		// When / Then: it fails naming the plan
		expect(() => define({ ...valid, accounts: ['personal' as const], plans })).toThrow(
			'plan pro offers team accounts',
		)
	})
})

describe('defineBilling credit rules', () => {
	const typed = {
		...valid,
		creditTypes: {
			paid: { label: 'Coins', priority: 2 },
			bonus: { label: 'Bonus', priority: 1, expiresAfterDays: 30 },
		},
	}

	it('should default to one never-expiring credits type', () => {
		// Given: a catalog declaring no credit types
		// When: it is defined
		const catalog = define(valid)
		// Then: the implicit type is the default and reversals take their defaults
		expect(catalog.defaultCreditType).toBe('credits')
		expect(catalog.reversals).toStrictEqual({
			refund: 'absorb',
			chargeback: 'debt',
			revokeAccess: true,
		})
	})

	it('should infer the default type from the only never-expiring type', () => {
		// Given: paid credits that never expire and bonus credits that do
		// When: it is defined
		// Then: paid is the default
		expect(define(typed).defaultCreditType).toBe('paid')
	})

	it('should accept a bonus type other than the default one', () => {
		// Given: a catalog naming its expiring type as the bonus type
		// When: it is defined
		// Then: the bonus type is kept
		expect(define({ ...typed, bonusCreditType: 'bonus' }).bonusCreditType).toBe('bonus')
	})

	it('should reject a bonus type that is the default or not a credit type', () => {
		// Given: the default type, and an undeclared type, named as the bonus type
		// When / Then: each is refused naming the rule
		const rule = 'bonusCreditType must name a declared credit type other than the default'
		expect(() => define({ ...typed, bonusCreditType: 'paid' })).toThrow(rule)
		expect(() => define({ ...typed, bonusCreditType: 'gems' })).toThrow(rule)
		expect(() => define({ ...valid, bonusCreditType: 'bonus' })).toThrow(rule)
	})

	it('should require a default type when several never expire', () => {
		// Given: two never-expiring types and no default
		const creditTypes = { ...typed.creditTypes, gift: { label: 'Gift', priority: 0 } }
		// When / Then: it fails naming the rule
		expect(() => define({ ...typed, creditTypes })).toThrow(
			'declare a defaultCreditType that names one of the credit types',
		)
	})

	it('should reject fractional amounts when credits are whole', () => {
		// Given: whole credits with a meter costing 0.5 credits
		const meters = { render: { credits: 0.5, label: 'Renders', unit: 'video' } }
		// When / Then: it fails naming the meter
		expect(() => define({ ...valid, integerCredits: true, meters })).toThrow(
			'meter render costs fractional credits',
		)
	})

	it('should reject an offer for an unknown plan', () => {
		// Given: an offer of a missing plan
		const offers = { day: { label: 'Day pass', plan: 'gold', durationDays: 1, credits: 50 } }
		// When / Then: the problem is named
		expect(() => define({ ...valid, offers })).toThrow('offer day grants unknown plan gold')
	})

	it('should keep quotes payable for 30 minutes unless the catalog says otherwise', () => {
		// Given: a catalog without a quote window and one with a two-hour window
		// When: each is defined
		// Then: the default is 30 minutes and the declared window is kept
		expect(define(valid).quoteMinutes).toBe(30)
		expect(define({ ...valid, quoteMinutes: 120 }).quoteMinutes).toBe(120)
	})

	it('should reject a quote window Stripe Checkout cannot hold', () => {
		// Given: windows shorter than 30 minutes and longer than a day
		// When / Then: each is refused with the field named
		expect(() => define({ ...valid, quoteMinutes: 10 })).toThrow('quoteMinutes')
		expect(() => define({ ...valid, quoteMinutes: 1441 })).toThrow('quoteMinutes')
	})

	it('should own the packs product code declares, in declaration order unless positioned', () => {
		// Given: code packs stated in both forms, the last placed first
		const creditPacks = {
			boost: { label: 'Boost', credits: 100, bonus: 20, price: 500 },
			chest: { label: 'Chest', grants: { paid: 400 }, price: 1500 },
			promo: { label: 'Promo', grants: { bonus: 50 }, price: 99, sortOrder: -1 },
		}
		// When: the catalog is defined
		const catalog = define({ ...typed, bonusCreditType: 'bonus', creditPacks })
		// Then: each is parsed to its lots, positioned by declaration order or its own sortOrder
		expect(
			Object.values(catalog.creditPacks).map((pack) => [pack.key, pack.grants, pack.sortOrder]),
		).toStrictEqual([
			['boost', { paid: 100, bonus: 20 }, 0],
			['chest', { paid: 400 }, 1],
			['promo', { bonus: 50 }, -1],
		])
		expect(define(valid).creditPacks).toStrictEqual({})
	})

	it('should reject a code pack the catalog cannot sell, naming the pack', () => {
		// Given: a code pack granting a type the catalog does not issue
		const creditPacks = { odd: { label: 'Odd', grants: { gems: 5 }, price: 100 } }
		// When / Then: the catalog fails to load, naming the pack and the problem
		expect(() => define({ ...typed, creditPacks })).toThrow(
			'pack odd: grants: gems is not a credit type of this catalog',
		)
	})

	it('should accept a parsed catalog defined again', () => {
		// Given: a parsed catalog with credit types, further currencies, relabelled reasons and a
		// Code pack
		const parsed = define({
			...typed,
			bonusCreditType: 'bonus',
			currencies: ['ngn'],
			reasons: { purchase: 'Bought', daily: 'Daily reward' },
			creditPacks: {
				boost: { label: 'Boost', credits: 100, bonus: 20, price: 500, prices: { ngn: 9000 } },
			},
		})
		// When: it is defined again, as tests and catalog variants do
		const again = define({ ...parsed, plans: parsed.plans })
		// Then: it parses to the same catalog
		expect(again).toStrictEqual(parsed)
		expect(again.reasons).toStrictEqual({
			adjustment: 'Adjustment',
			purchase: 'Bought',
			daily: 'Daily reward',
		})
	})
})

describe('publicCatalog', () => {
	it('preserves product keys in the tier comparison', () => {
		// Given a product with two tiers and one meter
		const catalog = defineBilling(valid)
		// When the public catalog is built
		const view = publicCatalog(catalog, [])
		// Then UI code can refer to tiers and meters by their declared keys
		expectTypeOf<(typeof view.plans)[number]['key']>().toEqualTypeOf<'free' | 'pro'>()
		expectTypeOf<(typeof view.meters)[number]['key']>().toEqualTypeOf<'render'>()
		expect(view.plans.map(({ key }) => key)).toStrictEqual(['free', 'pro'])
	})
})

describe('product access policies', () => {
	it('keeps an invite-only offer separate from the default plan and its checkout options', () => {
		const catalog = defineBilling({
			...valid,
			defaultPlan: 'free',
			features: { hd: 'HD exports' },
			plans: {
				...valid.plans,
				studio: { ...valid.plans.pro, enrollment: 'invite', features: ['hd'] },
			},
			transitions: { pro: { free: 'renewal' } },
		})
		expect(catalog.freePlan).toBe('free')
		expect(publicCatalog(catalog, []).plans.find((plan) => plan.key === 'studio')).toMatchObject({
			enrollment: 'invite',
			features: ['hd'],
		})
	})
})

test('schedules an equal-price switch by policy and refuses invite enrollment', () => {
	const catalog = defineBilling({
		...valid,
		plans: {
			...valid.plans,
			lateral: valid.plans.pro,
			managed: { ...valid.plans.pro, enrollment: 'invite' },
		},
		transitions: { pro: { lateral: 'renewal' } },
	})
	expect(planTransition(catalog, 'pro', 'lateral', 'personal')).toStrictEqual({
		kind: 'switch',
		timing: 'renewal',
	})
	expect(planTransition(catalog, 'pro', 'managed', 'personal')).toBeNull()
})
