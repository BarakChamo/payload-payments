/**
 * @description Subscribing, on the plugin's test host with the deterministic test provider: who may
 * subscribe and to what, one subscription and one trial per account, plans read from what the
 * provider reported (replays included), and the billing portal.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeTestPayload, testPayload } from './credits-test-support.js'
import { relationIdFor } from './ports.js'
import { DEFAULT_SLUGS } from './slugs.js'
import {
	accountsBody,
	catalog,
	checkoutBody,
	checkoutQuery,
	origin,
	subscriptionHarness,
} from './subscription-harness.js'
import { TEST_SUBSCRIPTIONS, testSubscriptions } from './testing/subscriptions.js'

let payload: Payload
const { call, subscriber, stateOf, report } = subscriptionHarness(() => payload)

beforeAll(async () => {
	payload = await testPayload(catalog, { subscriptions: testSubscriptions(catalog) })
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('subscribing', () => {
	it('should start the provider’s checkout with the plan, a first trial and the app’s return', async () => {
		// Given: a manager of a personal account
		const member = await subscriber('Ada')
		// When: they subscribe to Pro monthly
		const started = await call('/subscriptions/checkout', member.headers, {
			accountId: member.account,
			plan: 'pro',
		})
		// Then: the provider is asked for Pro with its 14-day trial, returning to the app's billing view
		expect(checkoutQuery(started.body)).toStrictEqual({
			account: member.account,
			plan: 'pro',
			annual: 'false',
			trialDays: '14',
			returnUrl: `${origin}/?billing=open`,
		})
	})

	it('should refuse a member who cannot manage the account', async () => {
		// Given: an ordinary member of a team
		const member = await subscriber('Grace')
		const team = await payload.create({
			collection: 'accounts',
			data: { name: 'Team' },
			overrideAccess: true,
		})
		await payload.create({
			collection: 'account-members',
			data: {
				account: team.id,
				user: relationIdFor(payload, 'users', member.userId),
				role: 'member',
			},
			overrideAccess: true,
		})
		// When: they try to subscribe the team
		const refused = await call('/subscriptions/checkout', member.headers, {
			accountId: String(team.id),
			plan: 'pro',
		})
		// Then: only owners and admins may
		expect(refused.status).toBe(403)
	})

	it('should refuse an invite-only plan, an interval the plan lacks and an unknown plan', async () => {
		// Given: a manager
		const member = await subscriber('Hedy')
		// When: they ask for each
		const asked = await Promise.all(
			[{ plan: 'vip' }, { plan: 'studio', annual: true }, { plan: 'gold' }].map(async (choice) =>
				call('/subscriptions/checkout', member.headers, { accountId: member.account, ...choice }),
			),
		)
		// Then: none is offered
		expect(asked.map((response) => response.status)).toStrictEqual([400, 400, 400])
	})

	it('should read the plan the provider reported, once across replays, and refuse a second subscription', async () => {
		// Given: a provider reporting a Pro subscription twice
		const member = await subscriber('Katherine')
		const event = { type: 'subscribed', account: member.account, reference: 'sub_k', plan: 'pro' }
		await report(event)
		await report(event)
		// When: the account is read, and its manager tries to subscribe again
		const state = await stateOf(member.headers, member.account)
		const again = await call('/subscriptions/checkout', member.headers, {
			accountId: member.account,
			plan: 'studio',
		})
		const rows = await payload.count({
			collection: DEFAULT_SLUGS.subscriptions,
			overrideAccess: true,
			where: { account: { equals: member.account } },
		})
		// Then: the account is on paid Pro, recorded once, and a second subscription is refused
		expect(state).toMatchObject({ plan: 'pro', status: 'active', includedGrant: 100 })
		expect([rows.totalDocs, again.status]).toStrictEqual([1, 409])
	})

	it('should give a plan’s trial only once per account', async () => {
		// Given: an account that trialled Pro and canceled
		const member = await subscriber('Mary')
		await report({
			type: 'subscribed',
			account: member.account,
			reference: 'sub_trial',
			plan: 'pro',
			trialDays: 14,
		})
		const trialing = await stateOf(member.headers, member.account)
		await report({ type: 'canceled', reference: 'sub_trial' })
		// When: its manager subscribes again
		const started = await call('/subscriptions/checkout', member.headers, {
			accountId: member.account,
			plan: 'pro',
		})
		// Then: the first subscription trialled, and the second starts without a trial
		expect(trialing).toMatchObject({ plan: 'pro', status: 'trialing' })
		expect(checkoutQuery(started.body)['trialDays']).toBe('0')
	})

	it('should open the provider’s portal for a manager', async () => {
		// Given: a manager
		const member = await subscriber('Radia')
		// When: they open the billing portal
		const opened = await call('/subscriptions/portal', member.headers, {
			accountId: member.account,
		})
		// Then: the provider's portal URL comes back, and the snapshot says a portal exists
		const read = await call('/accounts', member.headers)
		expect(checkoutBody.parse(opened.body).url).toBe(
			`https://subscriptions.example/portal/${member.account}`,
		)
		expect(accountsBody.parse(read.body).subscriptions).toStrictEqual({
			provider: TEST_SUBSCRIPTIONS,
			portal: true,
		})
	})
})
