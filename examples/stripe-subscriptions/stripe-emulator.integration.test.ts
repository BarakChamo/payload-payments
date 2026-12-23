/**
 * @description The Stripe example's credit packs against an in-process Stripe emulator
 * (`@emulators/stripe`), on the database `TEST_DB` selects. A buyer's checkout through billing's
 * route opens a real Checkout session that charges the quote inline. When it completes, the
 * emulator's signed webhook, delivered twice, grants the pack once through billing's lookup. An
 * expired session fails its payment. The emulator has no subscriptions, refunds or disputes; those
 * are proven against recorded Stripe answers in `src/stripe`, and against a sandbox in the live
 * test beside this one.
 */

import { createServer } from '@emulators/core'
import { seedFromConfig, stripePlugin } from '@emulators/stripe'
import { invariant } from '@tenets/invariant'
import { handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { createBillingClient } from 'payload-payments/client'
import { DEFAULT_SLUGS } from 'payload-payments/plugin'
import { USER_HEADER } from 'payload-payments/plugin/testing'
import { Stripe } from 'stripe'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { bootExample, closeExample, endpointFetch } from '../test-support.js'
import { catalog } from './src/catalog.js'
import { stripeExampleConfig } from './src/config.js'

const settings = { secretKey: 'sk_test_emulated', webhookSecret: 'whsec_emulated' }
// Https, as billing refuses a checkout page that is not.
const baseUrl = 'https://localhost'
const WEBHOOK = `${baseUrl}/api/billing/providers/stripe/webhook`
const emulator = createServer(stripePlugin, { baseUrl })

/**
 * @description Stripe's API, answered by the emulator. Its Checkout sessions omit what was charged,
 * and when, which real Stripe always reports, so a session read gets the quote's charge filled in.
 */
async function stripeApi(request: Request): Promise<Response> {
	const answered = await emulator.app.request(request)
	const isSession = new URL(request.url).pathname.startsWith('/v1/checkout/sessions/')
	if (!isSession || !answered.ok) {
		return answered
	}
	const session = z.record(z.string(), z.unknown()).parse(await answered.json())
	return Response.json({
		amount_total: 100,
		currency: 'usd',
		payment_intent: {
			id: 'pi_emulated',
			object: 'payment_intent',
			status: 'succeeded',
			latest_charge: {
				id: 'ch_emulated',
				object: 'charge',
				created: Math.floor(Date.now() / 1000),
			},
		},
		...session,
	})
}

const client = new Stripe(settings.secretKey, {
	httpClient: Stripe.createFetchHttpClient(async (input, init) =>
		stripeApi(new Request(input, init)),
	),
})

let payload: Payload
let seededPrice: string

beforeAll(async () => {
	seedFromConfig(
		emulator.store,
		baseUrl,
		{
			// The emulator only accepts `line_items[].price`; the inline quote is charged at this price.
			products: [{ name: 'Pack' }],
			prices: [{ product_name: 'Pack', currency: 'usd', unit_amount: 100 }],
			webhooks: [
				{
					url: WEBHOOK,
					events: ['checkout.session.completed', 'checkout.session.expired'],
					secret: settings.webhookSecret,
				},
			],
		},
		emulator.webhooks,
	)
	const seeded = await client.prices.list({ limit: 1 })
	const [price] = seeded.data
	invariant(price !== undefined, 'The emulator holds the seeded price.')
	seededPrice = price.id
	payload = await bootExample(async (db) => stripeExampleConfig({ db, stripe: settings, client }))
	// The emulator delivers its webhooks with `fetch`; they reach billing's routes here.
	vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		request.headers.set('host', 'localhost')
		return handleEndpoints({ config: payload.config, request })
	})
})

afterEach(() => {
	vi.restoreAllMocks()
})

afterAll(async () => {
	vi.unstubAllGlobals()
	await closeExample(payload)
})

/** @description A buyer on the test host, at a Stripe Checkout for the boost pack. */
async function atCheckout(name: string) {
	const user = await payload.create({
		collection: 'users',
		data: { name, role: 'user' },
		overrideAccess: true,
	})
	const fetcher = endpointFetch(payload, { [USER_HEADER]: String(user.id) })
	const billing = createBillingClient(catalog, fetcher, { base: `${baseUrl}/api/billing` })
	const read = async () => {
		const accounts = await billing.getAccounts()
		invariant(accounts.ok, 'A signed-in buyer can read their accounts.')
		const [account] = accounts.value.accounts
		invariant(account !== undefined, 'A new buyer has a personal account.')
		return account
	}
	const account = await read()
	const create = client.checkout.sessions.create.bind(client.checkout.sessions)
	const sessions = vi
		.spyOn(client.checkout.sessions, 'create')
		.mockImplementation(async (params) =>
			create({ ...params, line_items: [{ price: seededPrice, quantity: 1 }] }),
		)
	const started = await billing.buyPack(account.id, 'boost')
	invariant(started.ok, 'Stripe sells the boost pack in USD.')
	const found = await payload.find({
		collection: DEFAULT_SLUGS.payments,
		overrideAccess: true,
		where: { account: { equals: account.id } },
		sort: '-createdAt',
		limit: 1,
	})
	const payment = z
		.object({ reference: z.string(), checkoutRef: z.string(), quoteExpiresAt: z.string() })
		.parse(found.docs[0])
	return { url: started.value.url, params: sessions.mock.calls[0]?.[0], payment, read }
}

describe('credit packs through Stripe Checkout', () => {
	it('should charge the quote inline and grant the pack once across webhook redelivery', async () => {
		// Given: a buyer at Checkout for the 20-credit boost pack
		const buyer = await atCheckout('Ada')
		// When: they open the page and pay, and Stripe delivers the signed webhook twice
		const page = await emulator.app.request(buyer.url)
		await emulator.app.request(`${buyer.url}/complete`, { method: 'POST' })
		const delivery = emulator.webhooks
			.getDeliveries()
			.find((candidate) => candidate.event === 'checkout.session.completed')
		invariant(delivery !== undefined, 'The emulator delivered a signed webhook.')
		await emulator.webhooks.redeliver(delivery.id)
		// Then: the session charged the quote inline as a price before tax, closing no sooner than
		// the quote
		expect(buyer.params?.line_items).toStrictEqual([
			{
				price_data: {
					currency: 'usd',
					product_data: { name: 'Boost' },
					tax_behavior: 'exclusive',
					unit_amount: 100,
				},
				quantity: 1,
			},
		])
		expect(buyer.params?.expires_at).toBeGreaterThanOrEqual(
			Math.floor(Date.parse(buyer.payment.quoteExpiresAt) / 1000),
		)
		expect([page.status, delivery.status_code]).toStrictEqual([200, 200])
		// And: the buyer holds the 20 credits they were quoted, once
		await expect(buyer.read()).resolves.toMatchObject({ purchased: 20 })
	})

	it('should fail the payment when its Checkout session expires', async () => {
		// Given: a buyer who leaves Checkout without paying
		const buyer = await atCheckout('Grace')
		// When: Stripe expires the session and delivers its webhook
		await client.checkout.sessions.expire(buyer.payment.checkoutRef)
		// Then: billing looked the session up and closed the payment, granting nothing
		const closed = await payload.find({
			collection: DEFAULT_SLUGS.payments,
			overrideAccess: true,
			where: { reference: { equals: buyer.payment.reference } },
		})
		expect(closed.docs[0]).toMatchObject({ status: 'failed' })
		await expect(buyer.read()).resolves.toMatchObject({ purchased: 0 })
	})
})
