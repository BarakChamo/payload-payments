/**
 * @description Fixtures for the gateway flow suites on the plugin's test host: HTTP calls to billing's
 * routes and a provider's notice route, buyers with personal accounts, pending wallet checkouts,
 * payments made to look older, and reconcile runs as a scheduler makes them.
 */

import { invariant } from '@tenets/invariant'
import { handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { z } from 'zod'

import type { PaymentGateway } from '../gateway/index.js'
import { testGateway } from '../gateway/testing/index.js'
import {
	catalog,
	origin,
	packs,
	referenceOf,
	testPayload,
	testUser,
} from './credits-test-support.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { TEST_SUBSCRIPTIONS, testSubscriptions } from './testing/subscriptions.js'

/** @description The secret the suites' scheduler sends to reconcile. */
const RECONCILE_SECRET = 'cron-secret'
const HOUR = 3_600_000

const accountRow = z.object({ id: z.string(), purchased: z.number() })
const accountsBody = z.object({ accounts: z.array(accountRow) })

/** @description What one reconcile run reports. */
export const reportBody = z.object({
	checked: z.number(),
	confirmed: z.number(),
	failed: z.number(),
	unchanged: z.number(),
	errors: z.number(),
})

/**
 * @description The suites' gateways: a wallet taking NGN and GHS (with a GHS minimum), and one sharing
 * its name with the test subscription provider, as Stripe's does.
 */
export function suiteGateways() {
	return {
		wallet: testGateway({
			provider: 'wallet',
			currencies: ['ngn', 'ghs'],
			minimums: { ghs: 1_000_000 },
		}),
		shared: testGateway({ provider: TEST_SUBSCRIPTIONS, currencies: ['usd'] }),
	}
}

/** @description One boot of the test host with the gateways, subscriptions and reconcile. */
export async function gatewayHost(gateways: readonly PaymentGateway[]) {
	return testPayload(catalog, {
		payments: gateways,
		subscriptions: testSubscriptions(catalog),
		seedPacks: packs,
		reconcile: { secret: RECONCILE_SECRET, batch: 2 },
	})
}

/** @description Calls billing's routes on the Payload a suite booted. */
export function gatewayHarness(payloadOf: () => Payload) {
	async function call(
		path: string,
		init: { headers?: Record<string, string>; body?: unknown; method?: string } = {},
	) {
		const request = new Request(`${origin}/api/billing${path}`, {
			method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
			headers: { host: 'localhost', origin, 'content-type': 'application/json', ...init.headers },
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		})
		const response = await handleEndpoints({ config: payloadOf().config, request })
		return { status: response.status, body: z.unknown().parse(await response.json()) }
	}

	/** @description Posts a notice to a provider's notice route as it arrived. */
	async function notify(
		provider: string,
		notice: { readonly headers: Headers; readonly body: string },
	) {
		const request = new Request(`${origin}/api/billing/providers/${provider}/webhook`, {
			method: 'POST',
			headers: { host: 'localhost', ...Object.fromEntries(notice.headers) },
			body: notice.body,
		})
		const response = await handleEndpoints({ config: payloadOf().config, request })
		return response.status
	}

	/** @description A buyer and their personal account. */
	async function buyer(name: string, role: 'user' | 'admin' = 'user') {
		const user = await testUser(payloadOf(), name, role)
		const read = await call('/accounts', { headers: user.headers })
		const [account] = accountsBody.parse(read.body).accounts
		invariant(account !== undefined, 'A new user has a personal account.')
		const purchased = async () => {
			const latest = await call('/accounts', { headers: user.headers })
			return accountsBody.parse(latest.body).accounts[0]?.purchased
		}
		return { headers: user.headers, account: account.id, purchased }
	}

	/** @description A pending wallet payment for the coins pack in NGN; returns its reference. */
	async function pending(person: Awaited<ReturnType<typeof buyer>>) {
		const started = await call('/credit-packs/checkout', {
			headers: person.headers,
			body: { accountId: person.account, pack: 'coins', currency: 'ngn' },
		})
		return referenceOf(started)
	}

	/** @description Makes a payment look older, as reconcile and the late rule judge it. */
	async function age(
		reference: string,
		fields: { createdHoursAgo: number; quoteHoursAgo?: number },
	) {
		await payloadOf().update({
			collection: DEFAULT_SLUGS.payments,
			overrideAccess: true,
			where: { reference: { equals: reference } },
			data: {
				createdAt: new Date(Date.now() - fields.createdHoursAgo * HOUR).toISOString(),
				...(fields.quoteHoursAgo === undefined
					? {}
					: { quoteExpiresAt: new Date(Date.now() - fields.quoteHoursAgo * HOUR).toISOString() }),
			},
		})
	}

	/** @description Runs reconcile as a scheduler would. */
	async function reconcile(secret = RECONCILE_SECRET) {
		return call('/payments/reconcile', { headers: { authorization: `Bearer ${secret}` } })
	}

	return { call, notify, buyer, pending, age, reconcile }
}
