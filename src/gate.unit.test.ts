/** @description Behavior tests for gating an action on the account snapshot, as the server would. */

import { describe, expect, it } from 'vitest'

import { gate } from './gate.js'
import type { GateSnapshot } from './gate.js'

const available = { code: 'AVAILABLE', message: '', dailyRemaining: null, resetsAt: null } as const

/** @description A Pro account with 10 credits, two renders left in its allowance and four today. */
function snapshot(account: Partial<GateSnapshot['accounts'][number]> = {}): GateSnapshot {
	return {
		payerId: 'a',
		catalog: { meters: [{ key: 'render', credits: 3 }] },
		accounts: [
			{
				id: 'a',
				plan: 'pro',
				features: { css_export: true, api: false },
				accessGrants: [],
				actions: { render: { ...available, dailyRemaining: 4 } },
				remaining: { meters: { render: 2 } },
				spendableCredits: 10,
				...account,
			},
		],
	}
}

describe('gate', () => {
	it('should allow a feature the plan has and lock one it lacks', () => {
		// Given / When / Then: CSS export is on, the API is off
		expect([
			gate(snapshot(), { feature: 'css_export' }),
			gate(snapshot(), { feature: 'api' }),
		]).toStrictEqual([{ allowed: true }, { allowed: false, reason: 'FEATURE_LOCKED' }])
	})

	it('should require one of the plans, counting an access grant still running', () => {
		// Given: a Pro account, and a Free one with a VIP grant until next year
		const granted = snapshot({
			plan: 'free',
			accessGrants: [{ plan: 'vip', expiresAt: '2999-01-01T00:00:00.000Z' }],
		})
		// When / Then: Pro passes a Pro gate, the grant passes a VIP gate, and Pro fails a VIP gate
		expect([
			gate(snapshot(), { plan: ['pro', 'team'] }),
			gate(granted, { plan: ['vip'] }),
			gate(snapshot(), { plan: ['vip'] }),
		]).toStrictEqual([
			{ allowed: true },
			{ allowed: true },
			{ allowed: false, reason: 'PLAN_REQUIRED' },
		])
	})

	it('should pass on the server’s answer for one unit of a meter', () => {
		// Given: a meter the server says is used up today
		const used = snapshot({
			actions: { render: { ...available, code: 'QUOTA_EXHAUSTED', dailyRemaining: 0 } },
		})
		// When / Then: the gate says the same
		expect(gate(used, { meter: 'render' })).toStrictEqual({
			allowed: false,
			reason: 'QUOTA_EXHAUSTED',
		})
	})

	it('should check several units against today’s limit, the allowance and the credits', () => {
		// Given: two renders in the allowance, ten credits at three a render, four renders left today
		const account = snapshot()
		// When: it asks for four renders (two allowed, two at six credits), five, and the same four with 5 credits
		const four = gate(account, { meter: 'render', quantity: 4 })
		const five = gate(account, { meter: 'render', quantity: 5 })
		const poorer = gate(snapshot({ spendableCredits: 5 }), { meter: 'render', quantity: 4 })
		// Then: four fit, five pass today's limit, and five credits do not cover two renders
		expect([four, five, poorer]).toStrictEqual([
			{ allowed: true },
			{ allowed: false, reason: 'QUOTA_EXHAUSTED' },
			{ allowed: false, reason: 'INSUFFICIENT_CREDITS' },
		])
	})

	it('should refuse when there is no such account or meter', () => {
		// Given / When / Then: an account not in the snapshot, and a meter not in the catalog
		expect([
			gate(snapshot(), { feature: 'css_export' }, 'b'),
			gate(snapshot(), { meter: 'upscale' }),
		]).toStrictEqual([
			{ allowed: false, reason: 'NO_ACCOUNT' },
			{ allowed: false, reason: 'UNKNOWN_METER' },
		])
	})
})
