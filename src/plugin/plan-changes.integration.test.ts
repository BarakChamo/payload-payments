/**
 * @description Changing plans and billing overage, on the plugin's test host with the deterministic
 * test provider: an upgrade priced by the provider and sealed by billing, a downgrade and a
 * cancellation scheduled for renewal with undo, a tampered quote refused, and usage beyond the
 * plan's credits reported to the provider on the live subscription.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { closeTestPayload, testPayload, testUser } from './credits-test-support.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { catalog, quoteBody, subscriptionHarness } from './subscription-harness.js'
import { testSubscriptions } from './testing/subscriptions.js'

const provider = testSubscriptions(catalog)
const planRow = z.object({ plan: z.string() })
let payload: Payload
const { call, stateOf, report, subscribed, previewAndConfirm } = subscriptionHarness(() => payload)

beforeAll(async () => {
	payload = await testPayload(catalog, { subscriptions: provider })
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('changing plans', () => {
	it('should apply a priced upgrade at once', async () => {
		// Given: a paid Pro account
		const member = await subscribed('Barbara', 'pro')
		// When: its manager previews and confirms Studio
		const preview = await call('/plan-change', member.headers, {
			operation: 'preview',
			accountId: member.account,
			plan: 'studio',
		})
		const quote = quoteBody.parse(preview.body)
		const confirmed = await call('/plan-change', member.headers, {
			operation: 'confirm',
			accountId: member.account,
			token: quote.token,
		})
		const state = await stateOf(member.headers, member.account)
		// Then: the provider's price was quoted with the extra 400 credits for the rest of the period
		// (all but a day of it), and the account is on Studio now
		expect(quote).toMatchObject({ kind: 'upgrade', amountDue: 500 })
		expect(quote.additionalCredits).toBeGreaterThan(380)
		expect(quote.additionalCredits).toBeLessThan(400)
		expect(confirmed.body).toStrictEqual({ status: 'applied', url: null })
		expect(state.plan).toBe('studio')
	})

	// @lat: [[tests#Plan changes#Downgrade scheduled at renewal]]
	it('should schedule a downgrade at renewal, show it, undo it, and apply it when the period renews', async () => {
		// Given: a paid Studio account
		const member = await subscribed('Frances', 'studio')
		// When: its manager downgrades to Pro, undoes it, downgrades again, and the period renews
		const scheduled = await previewAndConfirm(member.headers, member.account, 'pro')
		const shown = await stateOf(member.headers, member.account)
		await call('/plan-change', member.headers, { operation: 'undo', accountId: member.account })
		const undone = await stateOf(member.headers, member.account)
		await previewAndConfirm(member.headers, member.account, 'pro')
		await report({ type: 'renewed', reference: 'sub_Frances' })
		const renewed = await payload.find({
			collection: DEFAULT_SLUGS.subscriptions,
			overrideAccess: true,
			where: { reference: { equals: 'sub_Frances' } },
		})
		// Then: the downgrade waits for renewal, is shown until undone, and takes effect at renewal
		expect(scheduled.body).toStrictEqual({ status: 'scheduled', url: null })
		expect([shown.plan, shown.scheduledChange?.plan]).toStrictEqual(['studio', 'pro'])
		expect(undone.scheduledChange).toBeNull()
		expect(renewed.docs.map((row) => planRow.parse(row).plan)).toStrictEqual(['pro'])
	})

	it('should schedule a cancellation for the end of the period', async () => {
		// Given: a paid Pro account
		const member = await subscribed('Lynn', 'pro')
		// When: its manager moves to Free
		const cancelled = await previewAndConfirm(member.headers, member.account, 'free')
		const state = await stateOf(member.headers, member.account)
		// Then: it stays on Pro until the period ends
		expect(cancelled.body).toStrictEqual({ status: 'scheduled', url: null })
		expect(state.plan).toBe('pro')
		expect(state.cancelsAt).not.toBeNull()
	})

	// @lat: [[tests#Plan changes#Tampered quote refused]]
	it('should refuse a tampered quote', async () => {
		// Given: a paid Pro account and a quote for Studio
		const member = await subscribed('Annie', 'pro')
		const preview = await call('/plan-change', member.headers, {
			operation: 'preview',
			accountId: member.account,
			plan: 'studio',
		})
		const { token } = quoteBody.parse(preview.body)
		// When: the quote is altered and confirmed
		const forged = await call('/plan-change', member.headers, {
			operation: 'confirm',
			accountId: member.account,
			token: `${token}x`,
		})
		// Then: billing refuses it
		expect(forged.status).toBe(409)
	})
})

describe('overage', () => {
	it('should bill usage beyond the plan’s credits on the live subscription', async () => {
		// Given: a paid Pro account with 100 credits, and the product's service account
		const member = await subscribed('Edith', 'pro')
		const service = await testUser(payload, 'Renderer', 'service')
		// When: the service debits 150 renders
		const debited = await call('/debit', service.headers, {
			userId: member.userId,
			key: 'renders-edith',
			meter: 'render',
			quantity: 150,
		})
		// Then: the 50 the credits could not cover are reported to the provider once
		expect(debited.status).toBe(200)
		expect(provider.usage.filter((usage) => usage.account === member.account)).toStrictEqual([
			{ account: member.account, meter: 'render', quantity: 50, key: 'renders-edith' },
		])
	})
})
