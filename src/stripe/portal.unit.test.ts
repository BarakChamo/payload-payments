/**
 * @description Behavior tests for the customer portal step of the catalog sync, against a fake
 * Stripe transport: the configuration is found by the catalog id in its metadata, created or
 * updated with billing's features, never deletes anything, and can be skipped.
 */

import { beforeEach, describe, expect, it } from 'vitest'

import { defineBilling } from '../catalog.js'
import { syncStripeCatalog } from './catalog.js'
import { fake, posted, serve } from './stripe-test-support.js'

const catalog = defineBilling({
	id: 'sample',
	accounts: ['personal'],
	currency: 'usd',
	meters: {},
	plans: { free: { grants: { credits: 5 }, label: 'Free', limits: {} } },
})

const empty = { object: 'list', data: [], has_more: false }
const list = (data: readonly unknown[]) => () => ({ object: 'list', data, has_more: false })

/** @description Stripe routes for a catalog with nothing to create, plus the portal's. */
function serveWith(configurations: readonly unknown[], extra: Parameters<typeof serve>[0] = {}) {
	serve({
		'GET /v1/billing/meters': () => empty,
		'GET /v1/products': () => empty,
		'GET /v1/prices': () => empty,
		'GET /v1/billing_portal/configurations': list(configurations),
		...extra,
	})
}

const portalCalls = () =>
	posted().filter((body) => [...body.keys()].some((key) => key.startsWith('features')))

beforeEach(() => {
	serve({})
})

describe('syncStripeCatalog portal', () => {
	it('should create a tagged configuration with billing features when none exists', async () => {
		// Given: a Stripe account with no portal configuration
		serveWith([], { 'POST /v1/billing_portal/configurations': () => ({ id: 'bpc_new' }) })
		// When: the catalog is synced
		const plan = await syncStripeCatalog(fake, catalog)
		// Then: one configuration is created, tagged with the catalog, with plan switching off and
		// cancellation at the period end
		expect(plan.portalConfiguration).toBe('bpc_new')
		expect(portalCalls().map((body) => Object.fromEntries(body))).toStrictEqual([
			{
				'metadata[billing_catalog]': 'sample',
				name: 'sample billing',
				'features[invoice_history][enabled]': 'true',
				'features[payment_method_update][enabled]': 'true',
				'features[subscription_cancel][enabled]': 'true',
				'features[subscription_cancel][mode]': 'at_period_end',
				'features[subscription_cancel][proration_behavior]': 'none',
				'features[subscription_update][enabled]': 'false',
			},
		])
	})

	it('should update the configuration found by metadata and leave unrelated ones alone', async () => {
		// Given: a configuration of another catalog, a hand-made one, and this catalog's
		serveWith(
			[
				{ id: 'bpc_other', metadata: { billing_catalog: 'other' } },
				{ id: 'bpc_manual', metadata: null },
				{ id: 'bpc_mine', metadata: { billing_catalog: 'sample' } },
			],
			{ 'POST /v1/billing_portal/configurations/bpc_mine': () => ({ id: 'bpc_mine' }) },
		)
		// When: the catalog is synced
		const plan = await syncStripeCatalog(fake, catalog)
		// Then: only its own configuration is updated, and none is created
		expect(plan.portalConfiguration).toBe('bpc_mine')
		expect(portalCalls()).toHaveLength(1)
		expect(posted().map((body) => body.get('metadata[billing_catalog]'))).toStrictEqual([null])
	})

	it('should disable cancellation when asked to', async () => {
		// Given: no configuration yet
		serveWith([], { 'POST /v1/billing_portal/configurations': () => ({ id: 'bpc_new' }) })
		// When: the catalog is synced with cancellation off
		await syncStripeCatalog(fake, catalog, { portal: { cancellation: 'off' } })
		// Then: the cancel feature is disabled, with no mode
		const [body] = portalCalls().map((call) => Object.fromEntries(call))
		expect(body).toMatchObject({ 'features[subscription_cancel][enabled]': 'false' })
		expect(body).not.toHaveProperty('features[subscription_cancel][mode]')
	})

	it('should make no portal calls when the portal is skipped', async () => {
		// Given: Stripe routes with no portal fixtures, so any portal request would fail
		serve({
			'GET /v1/billing/meters': () => empty,
			'GET /v1/products': () => empty,
			'GET /v1/prices': () => empty,
		})
		// When: the catalog is synced with the portal off
		const plan = await syncStripeCatalog(fake, catalog, { portal: false })
		// Then: it succeeds and reports no configuration
		expect(plan.portalConfiguration).toBeNull()
	})
})
