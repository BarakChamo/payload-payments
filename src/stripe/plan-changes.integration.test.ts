/**
 * @description Billing's plan changes through Stripe, on the plugin's test host with a fake Stripe
 * transport: an immediate upgrade confirmed at the quoted proration with access left to the paid
 * invoice, an annual downgrade scheduled at the paid boundary and undone with a cancellation, and a
 * catalog that defers or blocks a move refusing a stale quote without writing to Stripe.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { defineBilling } from '../index.js'
import { balanceOf } from '../plugin/balance.js'
import { closeTestPayload, testPayload } from '../plugin/credits-test-support.js'
import { recordSubscription } from '../plugin/subscription-records.js'
import {
	DAY,
	annualStripe,
	catalog,
	changesWith,
	customerAccount,
	posted,
	record,
	serve,
	subscriptionJson,
} from './stripe-test-support.js'

let payload: Payload

beforeAll(async () => {
	payload = await testPayload(catalog)
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('Stripe plan changes', () => {
	it('should confirm the quoted proration and leave access to the paid invoice', async () => {
		// Given: a paid Pro subscription whose upgrade Stripe prices at $3.25
		const account = await customerAccount(payload, 'Barbara', 'cus_member')
		const now = Math.floor(Date.now() / 1000)
		await recordSubscription(payload, record(account, { reference: 'sub_paid' }))
		serve({
			'GET /v1/subscriptions/sub_paid': () =>
				subscriptionJson({
					id: 'sub_paid',
					customer: 'cus_member',
					plan: 'pro',
					interval: 'month',
					start: now - DAY,
					end: now + DAY,
				}),
			'POST /v1/invoices/create_preview': () => ({ amount_due: 325 }),
			'POST /v1/subscriptions/sub_paid': () => ({
				pending_update: {},
				latest_invoice: { hosted_invoice_url: 'https://invoice.stripe.com/example' },
			}),
		})
		const { changes, synced } = changesWith(catalog, 'price_studio')
		// When: the manager previews Studio, a tampered quote is tried, and the real one confirmed
		const quote = await changes.preview(payload, account, 'studio')
		const tampered = changes.confirm(payload, account, `${quote.token}x`)
		await expect(tampered).rejects.toThrow('preview')
		const result = await changes.confirm(payload, account, quote.token)
		const balance = await balanceOf(payload, catalog, account.id)
		// Then: Stripe updates the subscription pending payment, billing records it again, and
		// Access waits for the paid invoice
		expect(quote.amountDue).toBe(325)
		expect(result).toStrictEqual({
			status: 'pending_payment',
			url: 'https://invoice.stripe.com/example',
		})
		expect(posted().at(-1)?.get('payment_behavior')).toBe('pending_if_incomplete')
		expect([synced, balance.plan.plan]).toStrictEqual([['sub_paid'], 'free'])
	})

	it('should schedule a lower annual tier at the paid boundary, and undo it and a cancellation', async () => {
		// Given: an annual Studio subscription with 300 days left
		const account = await customerAccount(payload, 'Frances', 'cus_annual')
		const now = Math.floor(Date.now() / 1000)
		const annualEnd = now + 300 * DAY
		const subscription = record(account, { reference: 'sub_annual', plan: 'studio', annual: true })
		await recordSubscription(payload, subscription)
		const stripe = annualStripe({ start: now - 65 * DAY, end: annualEnd })
		const { changes } = changesWith(catalog, 'price_pro_annual')
		// When: the manager downgrades to Pro, undoes it, cancels, and undoes that
		const quote = await changes.preview(payload, account, 'pro')
		const scheduled = await changes.confirm(payload, account, quote.token)
		const schedule = posted().find((body) => body.has('phases[1][start_date]'))
		await changes.undo(payload, account)
		const cancel = await changes.preview(payload, account, 'free')
		await changes.confirm(payload, account, cancel.token)
		const cancelled = stripe.cancelAtPeriodEnd
		await changes.undo(payload, account)
		// Then: the downgrade starts at the paid boundary on the annual Pro price, and both undos land
		expect(quote).toMatchObject({
			kind: 'downgrade',
			amountDue: 0,
			effectiveAt: new Date(annualEnd * 1000).toISOString(),
		})
		expect(scheduled.status).toBe('scheduled')
		expect(schedule?.get('phases[1][start_date]')).toBe(String(annualEnd))
		expect(schedule?.get('phases[1][items][0][price]')).toBe('price_pro_annual')
		expect([cancelled, stripe.cancelAtPeriodEnd, stripe.schedule]).toStrictEqual([
			true,
			false,
			null,
		])
	})

	it('should defer a move up when the catalog says so, and refuse it once the catalog blocks it', async () => {
		// Given: a paid Pro subscription, and a catalog that moves Pro to Studio at renewal
		const account = await customerAccount(payload, 'Lynn', 'cus_deferred')
		const now = Math.floor(Date.now() / 1000)
		await recordSubscription(payload, record(account, { reference: 'sub_deferred' }))
		serve({
			'GET /v1/subscriptions/sub_deferred': () =>
				subscriptionJson({
					id: 'sub_deferred',
					customer: 'cus_deferred',
					plan: 'pro',
					interval: 'month',
					start: now - DAY,
					end: now + DAY,
				}),
		})
		const deferred = defineBilling({ ...catalog, transitions: { pro: { studio: 'renewal' } } })
		const blocked = defineBilling({ ...catalog, transitions: { pro: { studio: 'blocked' } } })
		// When: the move is previewed, then confirmed after the catalog blocks it
		const preview = changesWith(deferred, 'price_studio').changes.preview(
			payload,
			account,
			'studio',
		)
		const quote = await preview
		const refused = changesWith(blocked, 'price_studio').changes.confirm(
			payload,
			account,
			quote.token,
		)
		// Then: nothing is due now, no credits are added, and the blocked change writes nothing
		expect(quote).toMatchObject({
			amountDue: 0,
			additionalCredits: 0,
			effectiveAt: new Date((now + DAY) * 1000).toISOString(),
		})
		await expect(refused).rejects.toThrow('eligibility')
		expect(posted()).toHaveLength(0)
	})
})
