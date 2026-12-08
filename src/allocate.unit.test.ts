/** @description Behavior tests for the credit waterfall and the allowance period. */

import { describe, expect, it } from 'vitest'

import { allocate, allocateCredits } from './allocate.js'
import type { AllocationRequest } from './allocate.js'
import { defineBilling } from './catalog.js'
import { currentPeriod } from './period.js'

const catalog = defineBilling({
	currency: 'usd',
	accounts: ['personal'],
	id: 'sample',
	meters: {
		render: { credits: 5, label: 'Renders', unit: 'video' },
		token: { credits: 0.001, label: 'Tokens', overage: { unitAmount: 0.0002 }, unit: 'token' },
	},
	plans: {
		free: { grants: { credits: 50, render: 2 }, label: 'Free', limits: {} },
	},
})

const request = (overrides: Partial<AllocationRequest>): AllocationRequest => ({
	canBillOverage: true,
	meter: 'render',
	plan: 'free',
	lots: [],
	quantity: 1,
	used: { credits: 0, included: {} },
	...overrides,
})

describe('allocate', () => {
	// @lat: [[tests#Allocation#Meter allowance before period credits]]
	it('should spend the meter allowance before period credits', () => {
		// Given: two included renders and fifty period credits
		// When: three renders are debited
		const result = allocate(catalog, request({ quantity: 3 }))
		// Then: two are included and one costs five credits
		expect(result).toStrictEqual({
			ok: true,
			value: { included: 2, overage: 0, periodCredits: 5, purchasedCredits: 0, draws: [] },
		})
	})

	// @lat: [[tests#Allocation#Lots after period credits]]
	it('should draw lots in the given order once the period credits are spent', () => {
		// Given: the allowance and period credits nearly used, a 2-credit lot before a 20-credit lot
		const used = { credits: 48, included: { render: 2 } }
		const lots = [
			{ id: 'bonus#0', remaining: 2 },
			{ id: 'paid#0', remaining: 20 },
		]
		// When: one render is debited
		const result = allocate(catalog, request({ lots, used }))
		// Then: two period credits, then the whole first lot and one credit of the second pay for it
		expect(result).toStrictEqual({
			ok: true,
			value: {
				included: 0,
				overage: 0,
				periodCredits: 2,
				purchasedCredits: 3,
				draws: [
					{ lot: 'bonus#0', credits: 2 },
					{ lot: 'paid#0', credits: 1 },
				],
			},
		})
	})

	it('should refuse a blocking meter the account cannot pay for', () => {
		// Given: everything spent
		const used = { credits: 50, included: { render: 2 } }
		// When: a render is debited
		const result = allocate(catalog, request({ lots: [{ id: 'paid#0', remaining: 1 }], used }))
		// Then: it is refused with what was needed and what was left
		expect(result).toStrictEqual({
			error: {
				available: 1,
				code: 'INSUFFICIENT_CREDITS',
				message: 'Not enough credits for 1 video.',
				required: 5,
			},
			ok: false,
		})
	})

	// @lat: [[tests#Allocation#Overage billed past credits]]
	it('should bill what an overage meter cannot cover', () => {
		// Given: one period credit left on a meter that bills overage
		const used = { credits: 49, included: {} }
		// When: three thousand tokens are debited
		const result = allocate(catalog, request({ meter: 'token', quantity: 3000, used }))
		// Then: one credit covers a thousand tokens and two thousand are billed
		expect(result).toStrictEqual({
			ok: true,
			value: { included: 0, overage: 2000, periodCredits: 1, purchasedCredits: 0, draws: [] },
		})
	})

	// @lat: [[tests#Allocation#Overage refused when unbillable]]
	it('should refuse overage when the account has no Stripe customer', () => {
		// Given: an overage meter, no credits, no customer to bill
		const used = { credits: 50, included: {} }
		// When: tokens are debited
		const result = allocate(
			catalog,
			request({ canBillOverage: false, meter: 'token', quantity: 10, used }),
		)
		// Then: it is refused
		expect(result.ok).toBe(false)
	})
})

describe('allocate with whole credits', () => {
	const whole = defineBilling({
		currency: 'usd',
		accounts: ['personal'],
		id: 'whole',
		integerCredits: true,
		meters: { render: { credits: 3, label: 'Renders', unit: 'video' } },
		plans: { free: { grants: { credits: 10 }, label: 'Free', limits: {} } },
	})

	it('should round a fractional cost up to a whole credit', () => {
		// Given: a meter costing three credits per unit
		// When: half a unit is debited
		const result = allocate(whole, request({ quantity: 0.5 }))
		// Then: it costs two whole credits, never one and a half
		expect(result).toMatchObject({ ok: true, value: { periodCredits: 2 } })
	})
})

describe('allocateCredits', () => {
	const funds = {
		plan: 'free',
		used: { credits: 45, included: {} },
		lots: [{ id: 'paid#0', remaining: 10 }],
	}

	it('should pay a product-priced cost from period credits, then lots', () => {
		// Given: five period credits left and a ten-credit lot
		// When: an item priced at twelve credits is bought
		const result = allocateCredits(catalog, funds, 12)
		// Then: five period credits and seven from the lot pay for it
		expect(result).toStrictEqual({
			ok: true,
			value: { periodCredits: 5, purchasedCredits: 7, draws: [{ lot: 'paid#0', credits: 7 }] },
		})
	})

	// @lat: [[tests#Allocation#Shortfall reports required and available]]
	it('should refuse with the required and available credits when the account is short', () => {
		// Given: fifteen credits available in all
		// When: an item priced at fifty credits is bought
		const result = allocateCredits(catalog, funds, 50)
		// Then: it is refused, reporting what was needed and what was left
		expect(result).toStrictEqual({
			ok: false,
			error: {
				available: 15,
				code: 'INSUFFICIENT_CREDITS',
				message: 'Not enough credits: 50 needed.',
				required: 50,
			},
		})
	})
})

describe('currentPeriod', () => {
	it('should use the UTC month without a subscription', () => {
		// Given: a moment mid-month
		// When: the period is resolved
		const period = currentPeriod(new Date('2026-11-20T10:00:00Z'))
		// Then: it spans the calendar month
		expect([period.key, period.end.toISOString()]).toStrictEqual([
			'2026-11-01T00:00:00.000Z',
			'2026-12-01T00:00:00.000Z',
		])
	})

	it('renews annual credits monthly at the original UTC day, clamped in short months', () => {
		const subscription = {
			annual: true,
			start: new Date('2024-01-31T12:00:00Z'),
			end: new Date('2025-01-31T12:00:00Z'),
		}
		const february = currentPeriod(new Date('2024-03-30T12:00:00Z'), subscription)
		expect([february.key, february.end.toISOString()]).toStrictEqual([
			'2024-02-29T12:00:00.000Z',
			'2024-03-31T12:00:00.000Z',
		])
	})

	it('should follow an active subscription period', () => {
		// Given: a subscription period from the 15th
		const start = new Date('2026-11-15T08:00:00Z')
		const end = new Date('2026-12-15T08:00:00Z')
		// When: the period is resolved inside it
		// Then: the subscription period is used
		expect(currentPeriod(new Date('2026-11-20T10:00:00Z'), { end, start }).key).toBe(
			start.toISOString(),
		)
	})
})
