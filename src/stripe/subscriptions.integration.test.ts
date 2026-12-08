/**
 * @description Stripe as billing's subscription provider, on the plugin's test host with a fake
 * Stripe transport (the emulator has no subscriptions): subscription Checkout parameters and the
 * account's new customer, subscription and schedule events recorded through the signed webhook for
 * the account of the subscription's customer (never the account its metadata names), and paid
 * invoices recorded as paid periods once across failures and replays.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { balanceOf } from '../plugin/balance.js'
import { closeTestPayload, testPayload } from '../plugin/credits-test-support.js'
import { customerRefOf } from '../plugin/customers.js'
import { DEFAULT_SLUGS } from '../plugin/slugs.js'
import { subscriptionByReference } from '../plugin/subscription-records.js'
import { stripeBilling } from './index.js'
import {
	DAY,
	catalog,
	customerAccount,
	deliver,
	fake,
	idempotencyKeysFor,
	lastPosted,
	newAccount,
	priceByLookupKey,
	serve,
	settings,
	subscriptionJson,
} from './stripe-test-support.js'

/** @description A paid invoice line for Pro from `start`, or the Studio upgrade from `middle`. */
function invoiceLine(upgrade: boolean, period: { start: number; middle: number; end: number }) {
	return {
		id: upgrade ? 'line_upgrade' : 'line_base',
		amount: 500,
		pricing: {
			price_details: {
				product: upgrade ? 'demo_plan_studio' : 'demo_plan_pro',
				price: { id: 'price', recurring: { interval: 'month' } },
			},
		},
		parent: { subscription_item_details: { subscription: 'sub_paid', proration: upgrade } },
		period: { start: upgrade ? period.middle : period.start, end: period.end },
	}
}

/** @description A subscription invoice for the customer; `in_failed` is still open. */
function paidInvoice(id: string, customer: string) {
	return {
		id,
		object: 'invoice',
		status: id === 'in_failed' ? 'open' : 'paid',
		customer,
		parent: { subscription_details: { subscription: 'sub_paid' } },
	}
}

const stripe = stripeBilling(catalog, settings, fake)
let payload: Payload

beforeAll(async () => {
	payload = await testPayload(catalog, {
		payments: [stripe.payments],
		subscriptions: stripe.subscriptions,
	})
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('Stripe subscription Checkout', () => {
	it('should subscribe with the plan and overage prices, the trial, and a recorded customer', async () => {
		// Given: an account without a Stripe customer, and Stripe's prices and Checkout
		const account = await newAccount(payload, 'Ada')
		serve({
			'GET /v1/prices': priceByLookupKey,
			'POST /v1/customers': () => ({ id: 'cus_ada' }),
			'POST /v1/checkout/sessions': () => ({
				id: 'cs_ada',
				url: 'https://checkout.stripe.com/c/pay/cs_ada',
			}),
		})
		// When: billing starts a monthly Pro checkout with its 7-day trial
		const started = await stripe.subscriptions.startCheckout({
			payload,
			account,
			plan: 'pro',
			annual: false,
			trialDays: 7,
			returnUrl: 'https://localhost/?billing=open',
		})
		// Then: Checkout subscribes the account's new customer to Pro and overage, with the trial
		const session = lastPosted()
		expect(started).toStrictEqual({
			ok: true,
			value: { url: 'https://checkout.stripe.com/c/pay/cs_ada' },
		})
		expect(session).toMatchObject({
			mode: 'subscription',
			customer: 'cus_ada',
			'line_items[0][price]': 'price_for_demo_plan_pro_month',
			'line_items[1][price]': 'price_for_demo_overage_video',
			'subscription_data[trial_period_days]': '7',
			'subscription_data[metadata][billingAccount]': account.id,
		})
		expect(session['automatic_tax[enabled]']).toBeUndefined()
		await expect(customerRefOf(payload, 'stripe', account.id)).resolves.toBe('cus_ada')
	})

	it('should have Stripe Tax add tax to the subscription and keep the address, when asked', async () => {
		// Given: an account with a Stripe customer, and Stripe's providers built with automatic tax
		const account = await customerAccount(payload, 'Hedy', 'cus_hedy')
		const taxed = stripeBilling(catalog, { ...settings, automaticTax: true }, fake)
		serve({
			'GET /v1/prices': priceByLookupKey,
			'POST /v1/checkout/sessions': () => ({
				id: 'cs_hedy',
				url: 'https://checkout.stripe.com/c/pay/cs_hedy',
			}),
		})
		// When: billing starts a monthly Pro checkout
		await taxed.subscriptions.startCheckout({
			payload,
			account,
			plan: 'pro',
			annual: false,
			trialDays: 0,
			returnUrl: 'https://localhost/?billing=open',
		})
		// Then: Checkout calculates tax for the subscription, and saves the address its renewal
		// invoices are taxed by
		expect(lastPosted()).toMatchObject({
			customer: 'cus_hedy',
			'automatic_tax[enabled]': 'true',
			'customer_update[address]': 'auto',
		})
	})
})

describe('Stripe subscription events', () => {
	it('should record a subscription and the downgrade its schedule holds', async () => {
		// Given: a customer's Studio subscription with a schedule moving to Pro at renewal
		const account = await customerAccount(payload, 'Grace', 'cus_grace')
		const now = Math.floor(Date.now() / 1000)
		const renewal = now + 29 * DAY
		const subscription = subscriptionJson({
			id: 'sub_grace',
			customer: 'cus_grace',
			plan: 'studio',
			interval: 'month',
			start: now - DAY,
			end: renewal,
			schedule: 'sched_grace',
		})
		serve({
			'GET /v1/subscriptions/sub_grace': () => subscription,
			'GET /v1/subscription_schedules/sched_grace': () => ({
				id: 'sched_grace',
				status: 'active',
				phases: [
					{ start_date: now - DAY, items: [{ price: { id: 'p1', product: 'demo_plan_studio' } }] },
					{ start_date: renewal, items: [{ price: { id: 'p2', product: 'demo_plan_pro' } }] },
				],
			}),
		})
		// When: Stripe reports the subscription updated
		const status = await deliver(payload, 'customer.subscription.updated', subscription)
		// Then: billing records Studio with Pro scheduled at the period end
		const recorded = await subscriptionByReference(payload, 'stripe', 'sub_grace')
		expect(status).toBe(200)
		expect(recorded).toMatchObject({
			account: account.id,
			plan: 'studio',
			status: 'active',
			scheduledChange: { plan: 'pro', at: new Date(renewal * 1000) },
		})
	})

	it("should ignore another database's subscription whose metadata names an account here", async () => {
		// Given: an account here, and a subscription another database sharing the Stripe account
		// created for its own customer, tagged with an account id that also exists here
		const local = await newAccount(payload, 'Hopper')
		const now = Math.floor(Date.now() / 1000)
		const subscription = {
			...subscriptionJson({
				id: 'sub_elsewhere',
				customer: 'cus_elsewhere',
				plan: 'studio',
				interval: 'month',
				start: now,
				end: now + 30 * DAY,
			}),
			metadata: { billingAccount: local.id, billingCatalog: catalog.id },
		}
		serve({ 'GET /v1/subscriptions/sub_elsewhere': () => subscription })
		// When: Stripe reports it to this database's webhook
		const status = await deliver(payload, 'customer.subscription.created', subscription)
		// Then: it is acknowledged and not recorded, and the account here stays on the free plan
		expect(status).toBe(200)
		await expect(
			subscriptionByReference(payload, 'stripe', 'sub_elsewhere'),
		).resolves.toBeUndefined()
		const balance = await balanceOf(payload, catalog, local.id)
		expect(balance.plan.plan).toBe('free')
	})

	it("should record a subscription for its customer's account, whatever its metadata names", async () => {
		// Given: a customer's subscription whose metadata names another account
		const owner = await customerAccount(payload, 'Lovelace', 'cus_lovelace')
		const other = await newAccount(payload, 'Babbage')
		const now = Math.floor(Date.now() / 1000)
		const subscription = {
			...subscriptionJson({
				id: 'sub_lovelace',
				customer: 'cus_lovelace',
				plan: 'pro',
				interval: 'month',
				start: now,
				end: now + 30 * DAY,
			}),
			metadata: { billingAccount: other.id, billingCatalog: catalog.id },
		}
		serve({ 'GET /v1/subscriptions/sub_lovelace': () => subscription })
		// When: Stripe reports it
		await deliver(payload, 'customer.subscription.created', subscription)
		// Then: billing records it for the customer's account
		await expect(subscriptionByReference(payload, 'stripe', 'sub_lovelace')).resolves.toMatchObject(
			{ account: owner.id, plan: 'pro' },
		)
	})
})

describe('Stripe paid invoices', () => {
	// @lat: [[tests#Stripe#Paid invoice lines recorded once]]
	it('should grant paid time and prorated credits once, through a failed invoice and replays', async () => {
		// Given: a Pro customer whose Studio upgrade was invoiced mid-period
		const account = await customerAccount(payload, 'Katherine', 'cus_invoices')
		const start = Math.floor(Date.UTC(2026, 10, 1) / 1000)
		const end = Math.floor(Date.UTC(2026, 11, 1) / 1000)
		const period = { start, middle: (start + end) / 2, end }
		serve({
			'GET /v1/invoices/in_failed': () => paidInvoice('in_failed', 'cus_invoices'),
			'GET /v1/invoices/in_up': () => paidInvoice('in_up', 'cus_invoices'),
			'GET /v1/invoices/in_base': () => paidInvoice('in_base', 'cus_invoices'),
			'GET /v1/invoices/in_up/lines': () => ({
				object: 'list',
				data: [invoiceLine(true, period)],
				has_more: false,
			}),
			'GET /v1/invoices/in_base/lines': () => ({
				object: 'list',
				data: [invoiceLine(false, period)],
				has_more: false,
			}),
		})
		// When: Stripe reports a failed invoice, then the upgrade, the base and the upgrade again
		const statuses = await Promise.all(
			['in_failed', 'in_up', 'in_base', 'in_up'].map(async (id) =>
				deliver(payload, 'invoice.paid', paidInvoice(id, 'cus_invoices')),
			),
		)
		// Then: the open invoice grants nothing, each paid line is recorded once, and the account is on
		// Studio with its prorated credits mid-period and free after the period
		const upgraded = await balanceOf(
			payload,
			catalog,
			account.id,
			new Date((period.middle + 60) * 1000),
		)
		const after = await balanceOf(payload, catalog, account.id, new Date(end * 1000))
		const receipts = await payload.count({
			collection: DEFAULT_SLUGS.paidPeriods,
			overrideAccess: true,
			where: { account: { equals: account.id } },
		})
		expect(statuses).toStrictEqual([200, 200, 200, 200])
		expect([upgraded.plan.plan, upgraded.remaining.credits]).toStrictEqual(['studio', 300])
		expect([after.plan.plan, receipts.totalDocs]).toStrictEqual(['free', 2])
	})

	it("should record a paid invoice from Stripe's current answer, whatever shape the event has", async () => {
		// Given: a customer, and an invoice.paid event in the shape an endpoint on an API version older
		// than 2025-03 sends: the subscription at the top level, no `parent`
		const account = await customerAccount(payload, 'Mary', 'cus_legacy')
		const start = Math.floor(Date.UTC(2026, 10, 1) / 1000)
		const end = Math.floor(Date.UTC(2026, 11, 1) / 1000)
		const legacy = {
			id: 'in_legacy',
			object: 'invoice',
			status: 'paid',
			customer: 'cus_legacy',
			subscription: 'sub_paid',
		}
		serve({
			'GET /v1/invoices/in_legacy': () => paidInvoice('in_legacy', 'cus_legacy'),
			'GET /v1/invoices/in_legacy/lines': () => ({
				object: 'list',
				data: [{ ...invoiceLine(false, { start, middle: start, end }), id: 'line_legacy' }],
				has_more: false,
			}),
		})
		// When: Stripe delivers it
		const status = await deliver(payload, 'invoice.paid', legacy)
		// Then: billing looked the invoice up and recorded its paid period
		const receipts = await payload.count({
			collection: DEFAULT_SLUGS.paidPeriods,
			overrideAccess: true,
			where: { account: { equals: account.id } },
		})
		expect([status, receipts.totalDocs]).toStrictEqual([200, 1])
	})
})

describe('Stripe customers', () => {
	it('should create a customer without a key another database could reuse', async () => {
		// Given: an account whose id other databases sharing the Stripe account also hand out
		const account = await newAccount(payload, 'Grace')
		serve({
			'GET /v1/prices': priceByLookupKey,
			'POST /v1/customers': () => ({ id: 'cus_grace' }),
			'POST /v1/checkout/sessions': () => ({
				id: 'cs_grace',
				url: 'https://checkout.stripe.com/c/pay/cs_grace',
			}),
		})
		// When: billing starts the account's first checkout
		await stripe.subscriptions.startCheckout({
			payload,
			account,
			plan: 'pro',
			annual: false,
			trialDays: 0,
			returnUrl: 'https://localhost/?billing=open',
		})
		// Then: Stripe creates a new customer rather than replaying one keyed by the account id (the
		// SDK's own retry key is random)
		expect(idempotencyKeysFor('/v1/customers')).toStrictEqual([
			expect.stringMatching(/^stripe-node-retry-/u),
		])
	})
})
