/**
 * @description The Stripe example against a real Stripe sandbox, through billing's routes. It runs
 * only when `STRIPE_SECRET_KEY` holds a test-mode key (`sk_test_...`) and skips otherwise. The
 * suite syncs the catalog idempotently and opens real subscription, pack and portal sessions. It
 * runs a paid subscription on a test clock and cancels and restores it, refunds a pack once, and
 * charges back a lost dispute. A live test has no public webhook URL: events are read back from
 * Stripe (or built from its objects) and delivered here signed with a local webhook secret.
 * Billing's records live only in the throwaway `TEST_DB` database. Nothing here writes the key
 * anywhere.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { createBillingClient } from 'payload-payments/client'
import { createAccountAccess, DEFAULT_SLUGS, saveCustomerRef } from 'payload-payments/plugin'
import { USER_HEADER } from 'payload-payments/plugin/testing'
import { planLookupKey, stripeClient, syncStripeCatalog } from 'payload-payments/stripe'
import type { Stripe } from 'stripe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootExample, closeExample, deliverNotice, endpointFetch } from '../test-support.js'
import { catalog } from './src/catalog.js'
import { stripeExampleConfig } from './src/config.js'

const secretKey = process.env['STRIPE_SECRET_KEY'] ?? ''
const sandbox = secretKey.startsWith('sk_test_')
// The suite signs the events it delivers, so any local secret will do.
const WEBHOOK_SECRET = 'whsec_local_live_test'
const ORIGIN = 'https://localhost'
const WEBHOOK = '/api/billing/providers/stripe/webhook'
const TIMEOUT_MS = 180_000

/** @description An event built around a Stripe object, as Stripe would send it. */
const eventOf = (type: string, object: unknown) => ({
	id: `evt_${crypto.randomUUID()}`,
	object: 'event',
	type,
	data: { object },
})

describe.skipIf(!sandbox)('the Stripe example in a Stripe sandbox', () => {
	// Built in beforeAll: a skipped suite's body still runs, and Stripe refuses an empty key.
	let stripe: Stripe
	let payload: Payload

	beforeAll(async () => {
		stripe = stripeClient({ secretKey })
		await syncStripeCatalog(stripe, catalog)
		payload = await bootExample(async (db) =>
			stripeExampleConfig({ db, stripe: { secretKey, webhookSecret: WEBHOOK_SECRET } }),
		)
	}, TIMEOUT_MS)

	afterAll(async () => {
		await closeExample(payload)
	})

	/** @description A signed-in user of the test host, their billing client and personal account. */
	async function person(role: 'user' | 'admin' = 'user') {
		const user = await payload.create({
			collection: 'users',
			data: { name: `Sandbox ${role}`, role },
			overrideAccess: true,
		})
		const fetcher = endpointFetch(payload, { [USER_HEADER]: String(user.id) })
		const client = createBillingClient(catalog, fetcher, { base: `${ORIGIN}/api/billing` })
		const read = async () => {
			const accounts = await client.getAccounts()
			invariant(accounts.ok, 'A signed-in user can read their accounts.')
			const [account] = accounts.value.accounts
			invariant(account !== undefined, 'A new user has a personal account.')
			return account
		}
		const { id } = await read()
		return { client, fetch: fetcher, account: id, read }
	}

	/** @description Delivers a Stripe event to billing's webhook, signed as Stripe signs it. */
	async function deliver(event: unknown) {
		const body = JSON.stringify(event)
		const signature = stripe.webhooks.generateTestHeaderString({
			payload: body,
			secret: WEBHOOK_SECRET,
		})
		const headers = new Headers({
			'stripe-signature': signature,
			'content-type': 'application/json',
		})
		await expect(deliverNotice(payload, WEBHOOK, { headers, body })).resolves.toBe(200)
	}

	/** @description Polls Stripe for the first event of a type about a payment intent. */
	async function eventFor(type: Stripe.Event['type'], intent: string) {
		// Bounded: Stripe emits test-mode events within seconds; give up after a minute.
		for (let attempt = 0; attempt < 30; attempt += 1) {
			const events = await stripe.events.list({ type, limit: 20 })
			const match = events.data.find((event) => {
				const object = z
					.object({ payment_intent: z.string().nullish() })
					.safeParse(event.data.object)
				return object.success && object.data.payment_intent === intent
			})
			if (match !== undefined) {
				return match
			}
			await new Promise((resolve) => {
				setTimeout(resolve, 2000)
			})
		}
		throw new Error(`No ${type} event arrived for ${intent}.`)
	}

	/**
	 * @description A pack checked out through billing and paid with a real payment intent for its
	 * quote. A hosted Checkout cannot be paid through the API, so the paid intent confirms the
	 * payment as a product-run one would; the emulator suite proves Checkout itself.
	 */
	async function paidPack(buyer: Awaited<ReturnType<typeof person>>, card: string) {
		const started = await buyer.client.buyPack(buyer.account, 'boost')
		expect(started.ok).toBe(true)
		const pending = await payload.find({
			collection: DEFAULT_SLUGS.payments,
			where: { account: { equals: buyer.account } },
			sort: '-createdAt',
			limit: 1,
			overrideAccess: true,
		})
		const payment = z
			.object({ reference: z.string(), amount: z.number(), currency: z.string() })
			.parse(pending.docs[0])
		const intent = await stripe.paymentIntents.create({
			amount: payment.amount,
			currency: payment.currency,
			payment_method: card,
			confirm: true,
			automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
			metadata: { billingPayment: payment.reference },
		})
		expect(intent.status).toBe('succeeded')
		const confirmed = await createAccountAccess(catalog).payments.confirm(payload, {
			reference: payment.reference,
			provider: 'stripe',
			providerRef: intent.id,
			amount: payment.amount,
			currency: payment.currency,
		})
		expect(confirmed.ok).toBe(true)
		return { reference: payment.reference, intent: intent.id }
	}

	it(
		'should sync the catalog once, and open subscription, pack and portal sessions',
		async () => {
			// Given: the catalog synced in beforeAll, and a signed-in buyer
			const again = await syncStripeCatalog(stripe, catalog)
			const buyer = await person()
			// When: they start a Pro subscription, a pack checkout and the billing portal
			const plan = await buyer.client.checkoutPlan(buyer.account, 'pro', false)
			const pack = await buyer.client.buyPack(buyer.account, 'boost')
			const portal = await buyer.client.openPortal(buyer.account)
			// Then: a second sync created nothing new, kept billing's portal configuration, and Stripe
			// hosted each session
			expect(again).toMatchObject({ products: [], prices: [], meters: [] })
			invariant(again.portalConfiguration !== null, 'The sync keeps a portal configuration.')
			const configuration = await stripe.billingPortal.configurations.retrieve(
				again.portalConfiguration,
			)
			expect(configuration.features).toMatchObject({
				subscription_update: { enabled: false },
				subscription_cancel: { enabled: true, mode: 'at_period_end' },
			})
			expect(plan.ok && plan.value.url).toMatch(/^https:\/\/checkout\.stripe\.com\//u)
			expect(pack.ok && pack.value.url).toMatch(/^https:\/\/checkout\.stripe\.com\//u)
			expect(portal.ok && portal.value.url).toMatch(/^https:\/\/billing\.stripe\.com\//u)
		},
		TIMEOUT_MS,
	)

	it(
		'should record a paid subscription from its webhooks, then cancel and restore it',
		async () => {
			// Given: a buyer whose Stripe customer pays a Pro subscription on a test clock
			const buyer = await person()
			const clock = await stripe.testHelpers.testClocks.create({
				frozen_time: Math.floor(Date.now() / 1000),
				name: 'payload-payments example',
			})
			try {
				const customer = await stripe.customers.create({ test_clock: clock.id })
				const method = await stripe.paymentMethods.attach('pm_card_visa', { customer: customer.id })
				await stripe.customers.update(customer.id, {
					invoice_settings: { default_payment_method: method.id },
				})
				await saveCustomerRef(payload, 'stripe', buyer.account, customer.id)
				const prices = await stripe.prices.list({
					lookup_keys: [planLookupKey(catalog, 'pro', 'month')],
					active: true,
				})
				const subscription = await stripe.subscriptions.create({
					customer: customer.id,
					items: [{ price: z.string().parse(prices.data[0]?.id) }],
					payment_behavior: 'error_if_incomplete',
				})
				const invoice = await stripe.invoices.retrieve(
					z.string().parse(subscription.latest_invoice),
				)
				// When: Stripe's subscription event arrives, and its paid invoice twice
				await deliver(eventOf('customer.subscription.created', subscription))
				await deliver(eventOf('invoice.paid', invoice))
				await deliver(eventOf('invoice.paid', invoice))
				// Then: the account is on Pro with its 500 credits, granted once
				await expect(buyer.read()).resolves.toMatchObject({ plan: 'pro', spendableCredits: 500 })
				// When: the owner moves to Free, then undoes it
				const preview = await buyer.client.previewChange(buyer.account, 'free')
				invariant(preview.ok, 'A move to Free can be previewed.')
				await buyer.client.changePlan({
					accountId: buyer.account,
					operation: 'confirm',
					token: preview.value.token,
				})
				const cancelling = await stripe.subscriptions.retrieve(subscription.id)
				await buyer.client.changePlan({ accountId: buyer.account, operation: 'undo' })
				const restored = await stripe.subscriptions.retrieve(subscription.id)
				// Then: Stripe cancelled at the period's end, then kept the subscription
				expect([cancelling.cancel_at_period_end, restored.cancel_at_period_end]).toStrictEqual([
					true,
					false,
				])
			} finally {
				await stripe.testHelpers.testClocks.del(clock.id)
			}
		},
		TIMEOUT_MS,
	)

	it(
		'should reverse a refunded pack once when Stripe reports the refund',
		async () => {
			// Given: an admin who paid for a pack with a real test card
			const admin = await person('admin')
			const { reference, intent } = await paidPack(admin, 'pm_card_visa')
			await expect(admin.read()).resolves.toMatchObject({ purchased: 20 })
			// When: they refund it, and Stripe's refund event is delivered twice
			const refund = await admin.fetch(`${ORIGIN}/api/billing/payments/${reference}/refund`, {
				method: 'POST',
				body: '{}',
			})
			expect(refund.status).toBe(200)
			const event = await eventFor('refund.created', intent)
			await deliver(event)
			await deliver(event)
			// Then: the credits are removed, once
			await expect(admin.read()).resolves.toMatchObject({ purchased: 0 })
		},
		TIMEOUT_MS,
	)

	it(
		'should freeze a disputed pack and charge it back when the dispute is lost',
		async () => {
			// Given: a pack paid with Stripe's dispute test card
			const buyer = await person()
			const { intent } = await paidPack(buyer, 'pm_card_createDispute')
			// When: Stripe opens the dispute
			const opened = await eventFor('charge.dispute.created', intent)
			await deliver(opened)
			// Then: the credits cannot be spent
			await expect(buyer.read()).resolves.toMatchObject({ purchased: 0 })
			// When: losing evidence is submitted and Stripe closes the dispute as lost
			const dispute = z.object({ id: z.string() }).parse(opened.data.object)
			await stripe.disputes.update(dispute.id, {
				evidence: { uncategorized_text: 'losing_evidence' },
				submit: true,
			})
			await deliver(await eventFor('charge.dispute.closed', intent))
			// Then: the payment records the lost dispute and nothing is spendable
			const payments = await payload.find({
				collection: DEFAULT_SLUGS.payments,
				where: { providerRef: { equals: intent } },
				overrideAccess: true,
			})
			expect(payments.docs[0]).toMatchObject({ dispute: 'lost' })
			await expect(buyer.read()).resolves.toMatchObject({ purchased: 0 })
		},
		TIMEOUT_MS,
	)
})
