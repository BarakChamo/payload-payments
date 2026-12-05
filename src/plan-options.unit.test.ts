/**
 * @description Behavior tests for the plan-choice helpers: each option state, the account-type
 * filter, who may choose, the older-server fallback, and the pending-change reads.
 */

import { describe, expect, it } from 'vitest'

import { canUndoChange, pendingChange, planOptions } from './plan-options.js'

interface TestPlan {
	readonly key: string
	readonly accounts: readonly string[]
	readonly enrollment?: 'invite' | 'self_serve' | null
}

const catalog: { readonly plans: readonly TestPlan[] } = {
	plans: [
		{ key: 'free', accounts: ['user', 'team'] },
		{ key: 'pro', accounts: ['user', 'team'], enrollment: 'self_serve' },
		{ key: 'team', accounts: ['team'] },
		{ key: 'partner', accounts: ['user', 'team'], enrollment: 'invite' },
		{ key: 'legacy', accounts: ['user', 'team'], enrollment: null },
	],
}

const account = {
	type: 'team',
	plan: 'free',
	canManage: true,
	eligiblePlans: ['free', 'pro', 'team', 'legacy'],
}

const stateOf = (options: readonly { plan: { key: string }; state: string }[]) =>
	options.map((option) => [option.plan.key, option.state])

describe('planOptions', () => {
	it('should mark the current, scheduled, invite, available and blocked plans in catalog order', () => {
		// Given: a team on free with a scheduled switch to pro and a server list that omits one plan
		const scheduled = {
			...account,
			scheduledChange: { plan: 'pro' },
			eligiblePlans: ['free', 'pro'],
		}
		// When: the options are listed
		const options = planOptions(scheduled, catalog)
		// Then: each plan has its state, in catalog order
		expect(stateOf(options)).toStrictEqual([
			['free', 'current'],
			['pro', 'scheduled'],
			['team', 'blocked'],
			['partner', 'invite'],
			['legacy', 'blocked'],
		])
	})

	it('should accept plans whose enrollment is typed as a plain string and keep their fields', () => {
		// Given: plans as a GraphQL layer types them, enrollment a string, with an extra field
		const loose: readonly { key: string; accounts: string[]; enrollment: string; title: string }[] =
			[
				{ key: 'pro', accounts: ['team'], enrollment: 'self_serve', title: 'Pro' },
				{ key: 'partner', accounts: ['team'], enrollment: 'invite', title: 'Partner' },
			]
		// When: the options are listed
		const options = planOptions({ ...account, eligiblePlans: ['pro', 'partner'] }, { plans: loose })
		// Then: only 'invite' changes the state, and the host's own fields come through
		expect(options.map((o) => [o.plan.title, o.state])).toStrictEqual([
			['Pro', 'available'],
			['Partner', 'invite'],
		])
	})

	it('should mark an eligible plan available', () => {
		// Given: a team on free
		// When: the options are listed
		const options = planOptions(account, catalog)
		// Then: eligible plans are available and choosable
		expect(options.filter((o) => o.state === 'available').map((o) => o.plan.key)).toStrictEqual([
			'pro',
			'team',
			'legacy',
		])
		expect(options.every((o) => o.choosable === (o.state === 'available'))).toBe(true)
	})

	it('should leave out plans for other account types', () => {
		// Given: a user account
		// When: the options are listed
		const options = planOptions({ ...account, type: 'user' }, catalog)
		// Then: the team-only plan is absent
		expect(options.map((o) => o.plan.key)).not.toContain('team')
	})

	it('should not make any plan choosable when the viewer cannot manage the account', () => {
		// Given: an account the viewer cannot manage
		// When: the options are listed
		const options = planOptions({ ...account, canManage: false }, catalog)
		// Then: plans are still available but none is choosable
		expect(options.some((o) => o.state === 'available')).toBe(true)
		expect(options.some((o) => o.choosable)).toBe(false)
	})

	it('should treat plans as available when the server sent no eligible list', () => {
		// Given: an older server's account, with the list omitted or null
		const omitted = { type: 'team', plan: 'free', canManage: true }
		const nulled = { ...omitted, eligiblePlans: null }
		// When: the options are listed
		// Then: every plan but the current and invite ones is available
		for (const input of [omitted, nulled]) {
			expect(stateOf(planOptions(input, catalog))).toStrictEqual([
				['free', 'current'],
				['pro', 'available'],
				['team', 'available'],
				['partner', 'invite'],
				['legacy', 'available'],
			])
		}
	})

	it('should accept a minimal GraphQL-shaped object with nulls and no extra fields', () => {
		// Given: the fields read, optional ones null
		const parsed = {
			type: 'user',
			plan: 'free',
			canManage: true,
			scheduledChange: null,
			eligiblePlans: null,
		}
		const plans = [{ key: 'free', accounts: ['user'], enrollment: null }]
		// When: the options are listed
		const options = planOptions(parsed, { plans })
		// Then: it typechecks without casts and reads the fields
		expect(options).toStrictEqual([{ plan: plans[0], state: 'current', choosable: false }])
	})
})

describe('canUndoChange', () => {
	it('should be true for a manager with a scheduled change or a cancellation', () => {
		// Given: accounts with a scheduled switch, and with a cancellation date
		// When: undo is asked
		// Then: both can be undone
		expect(canUndoChange({ canManage: true, scheduledChange: { plan: 'pro' } })).toBe(true)
		expect(canUndoChange({ canManage: true, cancelsAt: '2027-01-01T00:00:00.000Z' })).toBe(true)
	})

	it('should be false without a pending change or without manage rights', () => {
		// Given: a manager with nothing pending, and a non-manager with a change
		// When: undo is asked
		// Then: neither can undo
		expect(canUndoChange({ canManage: true, scheduledChange: null, cancelsAt: null })).toBe(false)
		expect(canUndoChange({ canManage: false, scheduledChange: { plan: 'pro' } })).toBe(false)
	})
})

describe('pendingChange', () => {
	const at = '2027-01-01T00:00:00.000Z'

	it('should read a scheduled plan change as a switch', () => {
		// Given: a scheduled change
		// When: the pending change is read
		// Then: it is a switch
		expect(pendingChange({ scheduledChange: { plan: 'pro', effectiveAt: at } })).toStrictEqual({
			kind: 'switch',
			plan: 'pro',
			at,
		})
	})

	it('should read a cancellation date as a cancel', () => {
		// Given: only a cancellation date
		// When: the pending change is read
		// Then: it is a cancel
		expect(pendingChange({ scheduledChange: null, cancelsAt: at })).toStrictEqual({
			kind: 'cancel',
			at,
		})
	})

	it('should prefer the scheduled change when both exist', () => {
		// Given: both
		// When: the pending change is read
		// Then: the switch wins
		expect(
			pendingChange({ scheduledChange: { plan: 'pro', effectiveAt: at }, cancelsAt: at }),
		).toStrictEqual({ kind: 'switch', plan: 'pro', at })
	})

	it('should be null when nothing is pending', () => {
		// Given: neither
		// When: the pending change is read
		// Then: null
		expect(pendingChange({})).toBeNull()
		expect(pendingChange({ scheduledChange: null, cancelsAt: null })).toBeNull()
	})
})
