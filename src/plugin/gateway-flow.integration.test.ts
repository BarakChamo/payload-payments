/**
 * @description Billing as the one adapter for every payment gateway, on the test host with two test
 * gateways and the test subscription provider: checkouts keep the gateway's checkout id, notices
 * are verified and payments decided by a lookup, outages are retried, late payments grant nothing,
 * and notices about subscriptions reach the subscription provider.
 */

import { handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { hmac } from '../gateway/index.js'
import { TEST_SIGNATURE_HEADER } from '../gateway/testing/index.js'
import { closeTestPayload, origin } from './credits-test-support.js'
import { gatewayHarness, gatewayHost, suiteGateways } from './gateway-harness.js'
import { paymentByReference } from './payment-records.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { subscriptionByReference } from './subscription-records.js'
import { TEST_SUBSCRIPTIONS } from './testing/subscriptions.js'

const { wallet, shared } = suiteGateways()
let payload: Payload
const { call, notify, buyer, pending, age } = gatewayHarness(() => payload)

beforeAll(async () => {
	payload = await gatewayHost([wallet.gateway, shared.gateway])
})

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('checkout through a gateway', () => {
	// @lat: [[tests#Host paths#Notice address follows the base path]]
	it.each([
		{ base: '', notice: '/api/billing/providers/wallet/webhook' },
		{ base: '/admin', notice: '/admin/api/billing/providers/wallet/webhook' },
	])('should give the gateway $notice for base path "$base"', async ({ base, notice }) => {
		// Given: a buyer on a host whose Next.js base path is `base`
		const person = await buyer(`Mounted${base}`)
		const start = vi.spyOn(wallet.gateway, 'startCheckout')
		vi.stubEnv('NEXT_BASE_PATH', base)
		// When: they check out; Next.js strips the base path from the URL and Payload's route adds it
		// back to the path
		const path = '/api/billing/credit-packs/checkout'
		const response = await handleEndpoints({
			config: payload.config,
			path: `${base}${path}`,
			request: new Request(`${origin}${path}`, {
				method: 'POST',
				headers: {
					host: 'localhost',
					origin,
					'content-type': 'application/json',
					...person.headers,
				},
				body: JSON.stringify({ accountId: person.account, pack: 'coins', currency: 'ngn' }),
			}),
		})
		// Then: the gateway is told to post its notice under the base path
		expect(response.status).toBe(200)
		expect(start.mock.calls[0]?.[0].noticeUrl).toBe(`${origin}${notice}`)
	})

	it('should keep the gateway’s checkout id on a 32-hex payment', async () => {
		// Given: a buyer
		const person = await buyer('Ada')
		// When: they check out through the wallet
		const reference = await pending(person)
		// Then: the payment has billing's reference and the wallet's checkout id
		expect(reference).toMatch(/^[0-9a-f]{32}$/u)
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({
			checkoutRef: `chk_${reference}`,
			status: 'pending',
		})
	})

	it('should fail the payment and answer 502 when the gateway refuses the checkout', async () => {
		// Given: a pack under the wallet's GHS minimum
		const person = await buyer('Grace')
		// When: it is bought in GHS
		const refused = await call('/credit-packs/checkout', {
			headers: person.headers,
			body: { accountId: person.account, pack: 'coins', currency: 'GHS' },
		})
		const failed = await payload.find({
			collection: DEFAULT_SLUGS.payments,
			overrideAccess: true,
			where: { and: [{ account: { equals: person.account } }, { status: { equals: 'failed' } }] },
		})
		// Then: the buyer is told why, and the payment is closed
		expect(refused.status).toBe(502)
		expect(refused.body).toMatchObject({ error: { code: 'BELOW_MINIMUM' } })
		expect(failed.totalDocs).toBe(1)
	})
})

describe('notices', () => {
	// @lat: [[tests#Payment decisions#Unpaid notice grants nothing]]
	it('should decide by the lookup: a notice for an unpaid checkout grants nothing', async () => {
		// Given: a checkout the buyer has not paid
		const person = await buyer('Hedy')
		const reference = await pending(person)
		// When: a genuine notice arrives anyway
		const status = await notify('wallet', wallet.notice({ type: 'payment', reference }))
		// Then: it is acknowledged, nothing is granted, and the payment was checked
		expect([status, await person.purchased()]).toStrictEqual([200, 0])
		const checked = await paymentByReference(payload, reference)
		expect(checked?.status).toBe('pending')
		expect(checked?.lastCheckedAt).toBeInstanceOf(Date)
	})

	// @lat: [[tests#Payment decisions#Down lookup is retried and grants once]]
	it('should ask the gateway to retry when its lookup is down, and grant once on redelivery', async () => {
		// Given: a paid checkout, and a gateway whose next lookup fails
		const person = await buyer('Katherine')
		const reference = await pending(person)
		wallet.pay(reference)
		wallet.failNextLookup()
		// When: the notice arrives, then again
		const notice = wallet.notice({ type: 'payment', reference })
		const first = await notify('wallet', notice)
		const second = await notify('wallet', notice)
		// Then: the first is retried, the second confirms the 120 coins
		expect([first, second, await person.purchased()]).toStrictEqual([503, 200, 120])
	})

	// @lat: [[tests#Payment decisions#Forged notice grants nothing]]
	it('should refuse a forged notice and change nothing', async () => {
		// Given: a paid checkout
		const person = await buyer('Mary')
		const reference = await pending(person)
		wallet.pay(reference)
		// When: a notice with a forged signature arrives
		const status = await notify('wallet', wallet.forged(reference))
		// Then: it is refused and nothing is granted
		expect([status, await person.purchased()]).toStrictEqual([400, 0])
	})

	// @lat: [[tests#Payment decisions#Late payment grants nothing]]
	it('should grant nothing for a payment confirmed long after its quote closed', async () => {
		// Given: a checkout paid two hours after its quote closed
		const person = await buyer('Radia')
		const reference = await pending(person)
		await age(reference, { createdHoursAgo: 3, quoteHoursAgo: 2 })
		wallet.pay(reference)
		// When: the notice arrives
		const status = await notify('wallet', wallet.notice({ type: 'payment', reference }))
		// Then: it is acknowledged, nothing is granted, and the payment is closed for an operator
		expect([status, await person.purchased()]).toStrictEqual([200, 0])
		await expect(paymentByReference(payload, reference)).resolves.toMatchObject({
			status: 'failed',
		})
	})

	// @lat: [[tests#Payment decisions#Unrelated notice goes to the subscription provider]]
	it('should acknowledge a notice about something else, and hand it to the subscription provider', async () => {
		// Given: a buyer, and a signed notice from the shared provider about a subscription
		const person = await buyer('Annie')
		const body = JSON.stringify({
			type: 'subscribed',
			account: person.account,
			reference: 'sub_shared',
			plan: 'vip',
		})
		const headers = new Headers({
			[TEST_SIGNATURE_HEADER]: hmac('sha256', 'test-gateway-secret', body),
		})
		// When: it reaches the shared route, and an unrelated wallet notice reaches the wallet's
		const forwarded = await notify(TEST_SUBSCRIPTIONS, { headers, body })
		const unrelated = await notify('wallet', wallet.notice({ type: 'ping' }))
		// Then: both are acknowledged, and the subscription provider recorded its subscription
		expect([forwarded, unrelated]).toStrictEqual([200, 200])
		await expect(
			subscriptionByReference(payload, TEST_SUBSCRIPTIONS, 'sub_shared'),
		).resolves.toMatchObject({
			account: person.account,
			plan: 'vip',
		})
	})
})
