/**
 * @description Billing gates against a real in-memory Payload: Payload `Access` functions that
 * admit the session's payer when its plan, features or credits allow, and `withBilling`, which
 * answers a refused endpoint call with billing's error body and hands an admitted one its account.
 * Gates read the payer once per request, however many there are.
 */

import type { Access, CollectionConfig, Endpoint } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { bootCredits, catalog, origin } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { requireFeature, requireMeter, requirePlan, withBilling } from './gates.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { ACCOUNT_HEADER } from './testing/accounts.js'

/** @description A host collection whose creates `access` guards. */
const guarded = (slug: string, create: Access): CollectionConfig => ({
	slug,
	access: { create, read: () => true },
	fields: [{ name: 'note', type: 'text' }],
})

const endpoint = (path: string, handler: Endpoint['handler']): Endpoint => ({
	method: 'get',
	path,
	handler,
})

const echo = withBilling(catalog, { feature: 'vip' }, async (_req, { account, read }) => {
	const { plan } = await read()
	return Response.json({ account: account.id, plan })
})

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits(undefined, {
		host: {
			collections: [
				guarded('vip-notes', requireFeature(catalog, 'vip')),
				guarded('vip-plan-notes', requirePlan(catalog, ['vip'])),
				guarded('five-renders', requireMeter(catalog, 'render', 5)),
				guarded('many-renders', requireMeter(catalog, 'render', 200)),
				guarded('one-render', requireMeter(catalog, 'render')),
			],
			endpoints: [
				endpoint('/echo', echo),
				endpoint(
					'/ordered',
					withBilling(
						catalog,
						[
							{ meter: 'render', quantity: 1 },
							{ plan: ['vip'] },
							{ meter: 'render', quantity: 500 },
						],
						() => Response.json({}),
					),
				),
				endpoint(
					'/cached',
					withBilling(catalog, [{ feature: 'vip' }, { plan: ['vip'] }], async (_req, { read }) => {
						await read()
						return Response.json({})
					}),
				),
			],
		},
	})
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description A person with 120 coins; with `vip`, they also bought a day of VIP access. */
async function payer(name: string, vip = false) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	if (vip) {
		await harness.call('/billing/offers/purchase', {
			headers: { ...buyer.headers, origin },
			body: { accountId: buyer.account, offer: 'day', key: `${name}:day` },
		})
	}
	return buyer
}

/** @description Whether a caller with `headers` may create in the guarded collection. */
async function admits(collection: string, headers: Record<string, string>) {
	const created = await harness.call(`/${collection}`, { headers, body: { note: 'x' } })
	return created.status === 201
}

describe('requireFeature and requirePlan', () => {
	it('should admit the payer whose plan or access grant has it, and nobody else', async () => {
		// Given: a person with a day of VIP access, a person without, and nobody signed in
		const vip = await payer('ada', true)
		const plain = await payer('bea')
		// When: each asks for the VIP feature and the VIP plan
		const answers = []
		for (const headers of [vip.headers, plain.headers, {}]) {
			answers.push([await admits('vip-notes', headers), await admits('vip-plan-notes', headers)])
		}
		// Then: only the VIP is admitted
		expect(answers).toStrictEqual([
			[true, true],
			[false, false],
			[false, false],
		])
	})
})

describe('requireMeter', () => {
	it('should admit the payer who can pay for that many units', async () => {
		// Given: a person with 120 coins and a person with none
		const rich = await payer('cy')
		const broke = await harness.person('dee')
		// When: they ask for five renders, and the rich one for two hundred
		const answers = [
			await admits('five-renders', rich.headers),
			await admits('many-renders', rich.headers),
			await admits('one-render', broke.headers),
		]
		// Then: only five renders with coins are admitted
		expect(answers).toStrictEqual([true, false, false])
	})
})

describe('withBilling', () => {
	it('should hand an admitted call its payer and what it can read', async () => {
		// Given: a person with a day of VIP access
		const vip = await payer('eve', true)
		// When: they call the endpoint
		const response = await harness.call('/echo', { headers: vip.headers })
		// Then: the handler gets their account on the free plan, VIP through the grant
		expect([response.status, response.body]).toStrictEqual([
			200,
			{ account: vip.account, plan: 'free' },
		])
	})

	it('should refuse with billing’s error body', async () => {
		// Given: a person without VIP, and one who selected an account that is not theirs
		const plain = await payer('fay')
		const intruder = await harness.person('gus')
		// When: they, the intruder and nobody call the endpoint
		const calls = [plain.headers, { ...intruder.headers, [ACCOUNT_HEADER]: plain.account }, {}]
		const answers = []
		for (const headers of calls) {
			const response = await harness.call('/echo', { headers })
			answers.push([response.status, response.body])
		}
		// Then: each gets its status and code
		expect(answers).toMatchObject([
			[403, { error: { code: 'FEATURE_LOCKED' } }],
			[403, { error: { code: 'NO_ACCOUNT' } }],
			[401, { error: { code: 'UNAUTHENTICATED' } }],
		])
	})

	it('should refuse at the first gate that fails, in order', async () => {
		// Given: a person with coins and no VIP
		const plain = await payer('hal')
		// When: they call an endpoint gated on a render, the VIP plan, then 500 renders
		const response = await harness.call('/ordered', { headers: plain.headers })
		// Then: the plan gate refuses
		expect([response.status, response.body]).toMatchObject([
			403,
			{ error: { code: 'PLAN_REQUIRED' } },
		])
	})

	it('should read the payer’s plan once however many gates ask', async () => {
		// Given: a VIP, and an endpoint behind two gates whose handler reads again
		const vip = await payer('ivy', true)
		const find = vi.spyOn(harness.payload, 'find')
		// When: they call it
		await harness.call('/cached', { headers: vip.headers })
		// Then: billing looked the account's access grants up once
		const grantReads = find.mock.calls.filter(
			([options]) => options.collection === DEFAULT_SLUGS.accessGrants,
		)
		find.mockRestore()
		expect(grantReads).toHaveLength(1)
	})
})
