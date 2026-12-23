/**
 * @description Fixtures for the Stripe adapter's suites: a fake Stripe transport that answers each
 * request from routes a test sets, signed webhook delivery to the plugin's endpoint, pending packs
 * and their paid Checkout sessions, accounts with a recorded Stripe customer, subscription records
 * and Stripe subscription bodies, and billing's plan changes over the adapter's. The emulator has
 * no subscriptions, so these stand in for Stripe.
 */

import { invariant } from '@tenets/invariant'
import { err } from '@tenets/result'
import { handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { Stripe } from 'stripe'

import { defineBilling, parseCreditPack, quotePack } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { membershipsOf } from '../plugin/accounts.js'
import type { Account } from '../plugin/accounts.js'
import { testUser } from '../plugin/credits-test-support.js'
import { saveCustomerRef } from '../plugin/customers.js'
import { setPayment } from '../plugin/payment-records.js'
import { createPayment } from '../plugin/payments.js'
import { planChanges } from '../plugin/plan-changes.js'
import type { SubscriptionRecord } from '../plugin/subscription-records.js'
import { stripePlanChanges } from './plan-changes.js'

export const settings = { secretKey: 'sk_test_fixture', webhookSecret: 'whsec_fixture' }
export const DAY = 86_400

/** @description Free, Pro (monthly or annual, with a trial) and Studio, with billed video overage. */
export const catalog = defineBilling({
	id: 'demo',
	accounts: ['personal'],
	currency: 'usd',
	meters: { video: { label: 'Video', unit: 'video', credits: 1, overage: { unitAmount: 5 } } },
	plans: {
		free: { label: 'Free', grants: { credits: 2 }, limits: {} },
		pro: {
			label: 'Pro',
			price: { monthly: 500, annual: 5000 },
			trialDays: 7,
			grants: { credits: 100 },
			limits: {},
		},
		studio: { label: 'Studio', price: { monthly: 1000 }, grants: { credits: 500 }, limits: {} },
	},
})

/** @description A Stripe request the fake received. */
export interface StripeCall {
	readonly method: string
	readonly path: string
	readonly body: URLSearchParams
	readonly idempotencyKey: string | null
}
type Responder = (call: StripeCall) => unknown

const routes = new Map<string, Responder>()
const calls: StripeCall[] = []

/** @description Fake Stripe: answers each request from the route set for its method and path. */
export const fake = new Stripe(settings.secretKey, {
	httpClient: Stripe.createFetchHttpClient(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		const call = {
			method: init?.method ?? 'GET',
			path: url.pathname,
			body: new URLSearchParams(typeof init?.body === 'string' ? init.body : url.search),
			idempotencyKey: new Headers(init?.headers).get('idempotency-key'),
		}
		calls.push(call)
		const responder = routes.get(`${call.method} ${call.path}`)
		return responder === undefined
			? Response.json(
					{ error: { message: `No fixture for ${call.method} ${call.path}` } },
					{ status: 404 },
				)
			: Response.json(responder(call))
	}),
})

/** @description Routes the fake answers until the next `serve`; clears what it received. */
export function serve(next: Readonly<Record<string, Responder>>): void {
	routes.clear()
	calls.length = 0
	for (const [route, responder] of Object.entries(next)) {
		routes.set(route, responder)
	}
}

/** @description The POSTed bodies the fake received since the last `serve`, in order. */
export const posted = () => calls.filter((call) => call.method === 'POST').map((call) => call.body)

/** @description The idempotency key of each request to a path since the last `serve`, in order. */
export const idempotencyKeysFor = (path: string) =>
	calls.filter((call) => call.path === path).map((call) => call.idempotencyKey)

/** @description The last body POSTed since the last `serve`, as fields. */
export const lastPosted = () => Object.fromEntries(posted().at(-1) ?? [])

/** @description A price whose id names the lookup key it was found by. */
export const priceByLookupKey = (call: StripeCall) => ({
	data: [{ id: `price_for_${call.body.get('lookup_keys[0]') ?? ''}` }],
})

/** @description Posts a body to the plugin's Stripe webhook route; answers its status. */
export async function post(payload: Payload, body: string, signature: string) {
	const request = new Request('https://localhost/api/billing/providers/stripe/webhook', {
		method: 'POST',
		headers: {
			host: 'localhost',
			'content-type': 'application/json',
			'stripe-signature': signature,
		},
		body,
	})
	const response = await handleEndpoints({ config: payload.config, request })
	return response.status
}

/** @description An event as Stripe would send it, signed with the webhook secret. */
export function signedEvent(type: string, object: Record<string, unknown>) {
	const body = JSON.stringify({
		id: `evt_${crypto.randomUUID()}`,
		object: 'event',
		type,
		api_version: '2025-01-01',
		created: Math.floor(Date.now() / 1000),
		data: { object },
		livemode: false,
		pending_webhooks: 1,
		request: null,
	})
	const signature = Stripe.webhooks.generateTestHeaderString({
		payload: body,
		secret: settings.webhookSecret,
	})
	return { headers: new Headers({ 'stripe-signature': signature }), body }
}

/** @description Signs an event as Stripe would and delivers it to the plugin's webhook route. */
export async function deliver(payload: Payload, type: string, object: Record<string, unknown>) {
	const event = signedEvent(type, object)
	return post(payload, event.body, event.headers.get('stripe-signature') ?? '')
}

/** @description A new user's personal account. */
export async function newAccount(payload: Payload, name: string): Promise<Account> {
	const user = await testUser(payload, name)
	const [account] = await membershipsOf(payload, catalog, user)
	invariant(account !== undefined, 'A new user has a personal account.')
	return account
}

/** @description A personal account whose Stripe customer is `customer`. */
export async function customerAccount(
	payload: Payload,
	name: string,
	customer: string,
): Promise<Account> {
	const account = await newAccount(payload, name)
	await saveCustomerRef(payload, 'stripe', account.id, customer)
	return account
}

/** @description An active Stripe subscription record for the account. */
export function record(account: Account, fields: Partial<SubscriptionRecord>): SubscriptionRecord {
	return {
		account: account.id,
		provider: 'stripe',
		reference: 'sub_paid',
		plan: 'pro',
		status: 'active',
		annual: false,
		periodStart: undefined,
		periodEnd: undefined,
		trialEnd: undefined,
		cancelAt: undefined,
		scheduledChange: undefined,
		...fields,
	}
}

/** @description A Stripe subscription on one catalog plan price. */
export function subscriptionJson(input: {
	readonly id: string
	readonly customer: string
	readonly plan: string
	readonly interval: 'month' | 'year'
	readonly start: number
	readonly end: number
	readonly schedule?: string | null
	readonly cancelAtPeriodEnd?: boolean
}) {
	return {
		id: input.id,
		object: 'subscription',
		customer: input.customer,
		status: 'active',
		metadata: {},
		trial_end: null,
		cancel_at: null,
		cancel_at_period_end: input.cancelAtPeriodEnd ?? false,
		pending_update: null,
		schedule: input.schedule ?? null,
		items: {
			data: [
				{
					id: `si_${input.plan}`,
					quantity: 1,
					current_period_start: input.start,
					current_period_end: input.end,
					price: {
						id: `price_${input.plan}_${input.interval}`,
						product: `demo_plan_${input.plan}`,
						currency: 'usd',
						recurring: { interval: input.interval },
					},
				},
			],
		},
	}
}

/** @description Billing's plan changes over Stripe's, with the price every lookup resolves to. */
export function changesWith(billing: BillingCatalog, price: string) {
	const synced: string[] = []
	const changes = stripePlanChanges({
		catalog: billing,
		stripe: fake,
		priceOf: async () => price,
		sync: async (_payload, id) => {
			synced.push(id)
		},
	})
	const provider = {
		name: 'stripe',
		startCheckout: async () =>
			err({ code: 'PROVIDER_UNAVAILABLE' as const, provider: 'stripe', message: 'Unused.' }),
	}
	return { changes: planChanges(billing, provider, changes), synced }
}

/**
 * @description Stripe for an annual Studio subscription that can be scheduled, released, cancelled
 * and restored; `state` shows what Stripe holds.
 */
export function annualStripe(input: { readonly start: number; readonly end: number }) {
	const state = { schedule: null as string | null, cancelAtPeriodEnd: false }
	serve({
		'GET /v1/subscriptions/sub_annual': () =>
			subscriptionJson({
				id: 'sub_annual',
				customer: 'cus_annual',
				plan: 'studio',
				interval: 'year',
				...input,
				schedule: state.schedule,
				cancelAtPeriodEnd: state.cancelAtPeriodEnd,
			}),
		'POST /v1/subscription_schedules': () => {
			state.schedule = 'sched_annual'
			return {
				id: 'sched_annual',
				phases: [{ start_date: input.start, items: [{ price: 'price_studio', quantity: 1 }] }],
			}
		},
		'POST /v1/subscription_schedules/sched_annual': () => ({ id: 'sched_annual', phases: [] }),
		'POST /v1/subscription_schedules/sched_annual/release': () => {
			state.schedule = null
			return { id: 'sched_annual' }
		},
		'POST /v1/subscriptions/sub_annual': (call) => {
			state.cancelAtPeriodEnd = call.body.get('cancel_at_period_end') === 'true'
			return { id: 'sub_annual' }
		},
	})
	return state
}

/** @description A pending Stripe payment for a 100-credit pack at $10.00. */
export async function pendingPackOn(payload: Payload, billing: BillingCatalog, name: string) {
	const boost = parseCreditPack(billing, {
		key: 'boost',
		label: 'Boost',
		credits: 100,
		price: 1000,
	})
	const user = await testUser(payload, name)
	const [account] = await membershipsOf(payload, billing, user)
	invariant(account !== undefined, 'A new user has a personal account.')
	invariant(boost.ok, 'The test pack fits the catalog.')
	const quote = quotePack(billing, { pack: boost.value, currency: 'usd' })
	invariant(quote.ok, 'The pack is priced in USD.')
	const payment = await createPayment(payload, {
		account,
		quote: quote.value,
		provider: 'stripe',
		quoteMinutes: billing.quoteMinutes,
	})
	const checkoutRef = `cs_${payment.reference}`
	await setPayment(payload, payment, { checkoutRef })
	return { account, payment: { ...payment, checkoutRef } }
}

/** @description A paid Checkout session for a payment, as Stripe reports it. */
export function completedSession(
	reference: string,
	charged: Record<string, unknown>,
	paidAt = new Date(),
) {
	return {
		id: `cs_${reference}`,
		object: 'checkout.session',
		mode: 'payment',
		status: 'complete',
		payment_status: 'paid',
		payment_intent: {
			id: `pi_${crypto.randomUUID()}`,
			object: 'payment_intent',
			status: 'succeeded',
			latest_charge: {
				id: `ch_${crypto.randomUUID()}`,
				object: 'charge',
				created: Math.floor(paidAt.getTime() / 1000),
			},
		},
		metadata: { billingPayment: reference },
		currency_conversion: null,
		...charged,
	}
}
