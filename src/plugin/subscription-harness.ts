/**
 * @description Fixtures for the subscription contract suites on the plugin's test host: a catalog
 * with a trialled Pro plan, Studio, an invite-only tier and billed overage; and calls a manager and
 * the test provider make over HTTP (subscribing, reading accounts, reporting provider events, and
 * previewing and confirming plan changes).
 */

import { invariant } from '@tenets/invariant'
import { handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { z } from 'zod'

import { hmac } from '../gateway/index.js'
import { TEST_SIGNATURE_HEADER } from '../gateway/testing/index.js'
import { defineBilling } from '../index.js'
import { testUser } from './credits-test-support.js'
import { TEST_SUBSCRIPTIONS } from './testing/subscriptions.js'

export const origin = 'https://localhost'

/** @description Free, a trialled Pro (monthly or annual), Studio and invite-only VIP. */
export const catalog = defineBilling({
	id: 'subs',
	accounts: ['personal', 'team'],
	currency: 'usd',
	meters: { render: { credits: 1, label: 'Renders', unit: 'video', overage: { unitAmount: 10 } } },
	plans: {
		free: { label: 'Free', grants: { credits: 1 }, limits: {} },
		pro: {
			label: 'Pro',
			price: { monthly: 500, annual: 5000 },
			trialDays: 14,
			grants: { credits: 100 },
			limits: {},
		},
		studio: { label: 'Studio', price: { monthly: 1000 }, grants: { credits: 500 }, limits: {} },
		vip: { label: 'VIP', enrollment: 'invite', grants: {}, limits: {} },
	},
})

const accountState = z.object({
	id: z.string(),
	plan: z.string(),
	status: z.string(),
	includedGrant: z.number(),
	cancelsAt: z.string().nullable(),
	scheduledChange: z.object({ plan: z.string(), effectiveAt: z.string() }).nullable(),
})
export const accountsBody = z.object({
	accounts: z.array(accountState),
	subscriptions: z.object({ provider: z.string(), portal: z.boolean() }).nullable(),
})
export const checkoutBody = z.object({ url: z.string() })
export const quoteBody = z.object({
	kind: z.string(),
	amountDue: z.number(),
	additionalCredits: z.number(),
	token: z.string(),
})

/** @description The query a checkout URL carries. */
export const checkoutQuery = (body: unknown) =>
	Object.fromEntries(new URL(checkoutBody.parse(body).url).searchParams)

/** @description Calls over HTTP on the Payload a suite booted. */
export function subscriptionHarness(payloadOf: () => Payload) {
	async function call(path: string, headers: Record<string, string>, body?: unknown) {
		const request = new Request(`${origin}/api/billing${path}`, {
			headers: { host: 'localhost', origin, 'content-type': 'application/json', ...headers },
			method: body === undefined ? 'GET' : 'POST',
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		})
		const response = await handleEndpoints({ config: payloadOf().config, request })
		return { status: response.status, body: z.unknown().parse(await response.json()) }
	}

	/** @description A new user, signed in, and their personal account. */
	async function subscriber(name: string) {
		const user = await testUser(payloadOf(), name)
		const read = await call('/accounts', user.headers)
		const [account] = accountsBody.parse(read.body).accounts
		invariant(account !== undefined, 'A new user has a personal account.')
		return { headers: user.headers, account: account.id, userId: user.id }
	}

	/** @description The account as the signed-in snapshot shows it. */
	async function stateOf(headers: Record<string, string>, account: string) {
		const read = await call('/accounts', headers)
		const found = accountsBody.parse(read.body).accounts.find((row) => row.id === account)
		invariant(found !== undefined, 'The member sees the account.')
		return found
	}

	/** @description The provider reporting an event in a signed notice, as its webhook would. */
	async function report(event: Record<string, unknown>) {
		const body = JSON.stringify(event)
		const request = new Request(`${origin}/api/billing/providers/${TEST_SUBSCRIPTIONS}/webhook`, {
			method: 'POST',
			headers: {
				host: 'localhost',
				'content-type': 'application/json',
				[TEST_SIGNATURE_HEADER]: hmac('sha256', 'test-gateway-secret', body),
			},
			body,
		})
		const delivered = await handleEndpoints({ config: payloadOf().config, request })
		invariant(delivered.status === 200, 'The test provider accepts its notices.')
	}

	/** @description An account that subscribed to a plan a day ago and paid for its first period. */
	async function subscribed(name: string, plan: string) {
		const member = await subscriber(name)
		const at = new Date(Date.now() - 86_400_000).toISOString()
		await report({
			type: 'subscribed',
			account: member.account,
			reference: `sub_${name}`,
			plan,
			at,
		})
		return member
	}

	/** @description Previews a change to `plan` and confirms the quote. */
	async function previewAndConfirm(headers: Record<string, string>, account: string, plan: string) {
		const preview = await call('/plan-change', headers, {
			operation: 'preview',
			accountId: account,
			plan,
		})
		const { token } = quoteBody.parse(preview.body)
		return call('/plan-change', headers, { operation: 'confirm', accountId: account, token })
	}

	return { call, subscriber, stateOf, report, subscribed, previewAndConfirm }
}
