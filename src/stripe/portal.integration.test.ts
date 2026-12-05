/**
 * @description The customer portal `openPortal` opens, on the plugin's test host with a fake Stripe
 * transport: the configuration the sync tagged is found by metadata, an explicit setting wins, and
 * a lookup that finds nothing or fails leaves Stripe's default in place.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeTestPayload, testPayload } from '../plugin/credits-test-support.js'
import { stripeBilling } from './index.js'
import {
	catalog,
	customerAccount,
	fake,
	lastPosted,
	serve,
	settings,
} from './stripe-test-support.js'

let payload: Payload

beforeAll(async () => {
	const stripe = stripeBilling(catalog, settings, fake)
	payload = await testPayload(catalog, {
		payments: [stripe.payments],
		subscriptions: stripe.subscriptions,
	})
})

afterAll(async () => {
	await closeTestPayload(payload)
})

const configurations = (data: readonly unknown[]) => () => ({
	object: 'list',
	data,
	has_more: false,
})
const session = { id: 'bps_1', url: 'https://billing.stripe.com/p/session/bps_1' }

/**
 * @description A responder that throws on its first three calls (the SDK retries a failed request,
 * twice by default), then answers like `next`.
 */
function failUntilRetried(next: () => unknown) {
	let failures = 0
	return () => {
		if (failures < 3) {
			failures += 1
			throw new Error('Stripe is down')
		}
		return next()
	}
}

async function open(billing: ReturnType<typeof stripeBilling>, name: string) {
	const account = await customerAccount(payload, name, `cus_${name}`)
	const { openPortal } = billing.subscriptions
	invariant(openPortal !== undefined, 'Stripe subscriptions open the portal.')
	return openPortal({ payload, account, returnUrl: 'https://localhost/' })
}

describe('openPortal configuration', () => {
	it('should open the configuration found by its catalog metadata', async () => {
		// Given: Stripe holding configurations of another catalog and this one
		serve({
			'GET /v1/billing_portal/configurations': configurations([
				{ id: 'bpc_other', metadata: { billing_catalog: 'other' } },
				{ id: 'bpc_demo', metadata: { billing_catalog: 'demo' } },
			]),
			'POST /v1/billing_portal/sessions': () => session,
		})
		// When: billing opens the portal
		const opened = await open(stripeBilling(catalog, settings, fake), 'Ada')
		// Then: the session uses this catalog's configuration
		expect(opened).toStrictEqual({ ok: true, value: { url: session.url } })
		expect(lastPosted()).toMatchObject({ configuration: 'bpc_demo', customer: 'cus_Ada' })
	})

	it('should prefer the configuration the host sets, without looking one up', async () => {
		// Given: a configured id and no configuration route at all
		serve({ 'POST /v1/billing_portal/sessions': () => session })
		// When: billing opens the portal
		await open(
			stripeBilling(catalog, { ...settings, portalConfiguration: 'bpc_host' }, fake),
			'Hedy',
		)
		// Then: the session uses the host's configuration
		expect(lastPosted()).toMatchObject({ configuration: 'bpc_host' })
	})

	it('should look up once, and open Stripe default when none exists', async () => {
		// Given: Stripe with no tagged configuration
		let lookups = 0
		serve({
			'GET /v1/billing_portal/configurations': () => {
				lookups += 1
				return configurations([])()
			},
			'POST /v1/billing_portal/sessions': () => session,
		})
		const billing = stripeBilling(catalog, settings, fake)
		// When: billing opens the portal twice
		await open(billing, 'Grace')
		const opened = await open(billing, 'Edith')
		// Then: no configuration is passed, the miss was looked up once, and the portal opened
		expect(opened.ok).toBe(true)
		expect(lastPosted()).not.toHaveProperty('configuration')
		expect(lookups).toBe(1)
	})

	it('should open the portal without a configuration when the lookup fails, and retry later', async () => {
		// Given: a lookup that fails once, then finds the configuration
		serve({
			'GET /v1/billing_portal/configurations': failUntilRetried(
				configurations([{ id: 'bpc_demo', metadata: { billing_catalog: 'demo' } }]),
			),
			'POST /v1/billing_portal/sessions': () => session,
		})
		const billing = stripeBilling(catalog, settings, fake)
		// When: billing opens the portal twice
		const first = await open(billing, 'Katherine')
		const afterFailure = lastPosted()
		await open(billing, 'Dorothy')
		// Then: the first opens with Stripe's default, the second finds the configuration
		expect(first.ok).toBe(true)
		expect(afterFailure).not.toHaveProperty('configuration')
		expect(lastPosted()).toMatchObject({ configuration: 'bpc_demo' })
	})
})
