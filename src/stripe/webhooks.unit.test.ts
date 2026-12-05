/**
 * @description Behavior tests for the Stripe webhook helpers: the event list stays in step with the
 * code that dispatches on events and with the docs, the ENDPOINT_URL is composed from the host's
 * API base path, and the check reports and repairs an endpoint's subscription against a fake
 * Stripe.
 */

import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vitest'

import { fake, posted, serve } from './stripe-test-support.js'
import { STRIPE_WEBHOOK_EVENTS, checkStripeWebhook, stripeWebhookUrl } from './webhooks.js'

const ENDPOINT_URL = 'https://app.example.com/api/billing/providers/stripe/webhook'
const { required, optional } = STRIPE_WEBHOOK_EVENTS
const EVENT =
	/(?<=['`])(?:checkout\.session|customer\.subscription|subscription_schedule|invoice|refund|charge\.dispute|radar\.early_fraud_warning)\.[a-z_]+(?=['`])/gu

const read = async (path: string) => readFile(new URL(path, import.meta.url), 'utf8')
const eventsIn = (text: string) => [...new Set([...text.matchAll(EVENT)].map((match) => match[0]))]

const endpoint = (fields: Record<string, unknown>) => ({
	id: 'we_1',
	url: ENDPOINT_URL,
	status: 'enabled',
	enabled_events: [],
	...fields,
})
const serveEndpoints = (data: readonly unknown[]) => {
	serve({
		'GET /v1/webhook_endpoints': () => ({ object: 'list', data, has_more: false }),
		'POST /v1/webhook_endpoints/we_1': () => ({ id: 'we_1' }),
	})
}

describe('STRIPE_WEBHOOK_EVENTS', () => {
	it('should include every event the gateway and notice code dispatch on', async () => {
		// Given: the event names the payment gateway and the subscription notices mention
		const dispatched = eventsIn(
			(await read('./payments.ts')) + (await read('./subscription-notices.ts')),
		)
		// When: they are compared with the exported list
		const listed = new Set<string>([...required, ...optional])
		// Then: none is missing from it
		expect(dispatched.filter((event) => !listed.has(event))).toStrictEqual([])
	})

	it('should match the events docs/stripe.md lists', async () => {
		// Given: the events named in the docs' webhook section
		const docs = await read('../../docs/stripe.md')
		const section = docs.slice(
			docs.indexOf('Register the webhook'),
			docs.indexOf('Customer portal.**'),
		)
		// When: they are compared with the exported list
		// Then: the docs name exactly the required and optional events
		expect(eventsIn(section).toSorted()).toStrictEqual([...required, ...optional].toSorted())
	})
})

describe('stripeWebhookUrl', () => {
	it('should compose the route under the API base path, without a doubled slash', () => {
		// Given: an origin with a trailing slash, and a host that mounts the API under /admin/api
		// When: the URLs are composed
		// Then: the default base path is /api/billing and a custom one replaces it
		expect(stripeWebhookUrl('https://app.example.com/')).toBe(ENDPOINT_URL)
		expect(stripeWebhookUrl('https://app.example.com', '/admin/api/billing')).toBe(
			'https://app.example.com/admin/api/billing/providers/stripe/webhook',
		)
	})
})

describe('checkStripeWebhook', () => {
	it('should report that no endpoint has the ENDPOINT_URL', async () => {
		// Given: an endpoint at another ENDPOINT_URL
		serveEndpoints([endpoint({ url: 'https://other.example.com/hook' })])
		// When: the URL is checked
		const check = await checkStripeWebhook(fake, ENDPOINT_URL)
		// Then: nothing is found
		expect(check).toStrictEqual({
			found: false,
			endpoint: null,
			enabled: false,
			missing: [],
			missingOptional: [],
			added: [],
		})
	})

	it('should report a complete endpoint, noting the optional event it lacks', async () => {
		// Given: an endpoint subscribed to every required event
		serveEndpoints([endpoint({ enabled_events: [...required] })])
		// When: the URL is checked
		const check = await checkStripeWebhook(fake, ENDPOINT_URL)
		// Then: nothing required is missing
		expect(check).toMatchObject({
			found: true,
			endpoint: 'we_1',
			enabled: true,
			missing: [],
			missingOptional: [...optional],
			added: [],
		})
	})

	it('should only report missing events, making no update, unless asked to fix', async () => {
		// Given: an endpoint lacking two required events
		serveEndpoints([endpoint({ enabled_events: required.slice(2) })])
		// When: the URL is checked without fix
		const check = await checkStripeWebhook(fake, ENDPOINT_URL)
		// Then: the two are reported and nothing is written
		expect(check.missing).toStrictEqual(required.slice(0, 2))
		expect(posted()).toStrictEqual([])
	})

	it('should add the missing events to the ones it has, never removing any', async () => {
		// Given: an endpoint with one extra event and without the required ones
		serveEndpoints([endpoint({ enabled_events: ['charge.refunded'] })])
		// When: the URL is checked with fix and optional
		const check = await checkStripeWebhook(fake, ENDPOINT_URL, { fix: true, optional: true })
		// Then: the update carries the union, and the added events are reported
		expect(
			posted()
				.flatMap((body) => Object.entries(Object.fromEntries(body)))
				.filter(([key]) => key.startsWith('enabled_events'))
				.map(([, value]) => value),
		).toStrictEqual(['charge.refunded', ...required, ...optional])
		expect(check.added).toStrictEqual([...required, ...optional])
	})

	it('should leave the optional event out when not asked for it', async () => {
		// Given: an endpoint lacking one required event and the optional one
		serveEndpoints([endpoint({ enabled_events: required.slice(1) })])
		// When: the URL is checked with fix only
		const check = await checkStripeWebhook(fake, ENDPOINT_URL, { fix: true })
		// Then: only the required event is added
		expect(check.added).toStrictEqual(required.slice(0, 1))
		expect(check.missingOptional).toStrictEqual([...optional])
	})

	it('should treat an endpoint enabled for every event as missing nothing', async () => {
		// Given: a wildcard endpoint
		serveEndpoints([endpoint({ enabled_events: ['*'] })])
		// When: the URL is checked with fix
		const check = await checkStripeWebhook(fake, ENDPOINT_URL, { fix: true, optional: true })
		// Then: nothing is missing or added, and no update is made
		expect(check).toMatchObject({ missing: [], missingOptional: [], added: [] })
		expect(posted()).toStrictEqual([])
	})

	it('should report a disabled endpoint', async () => {
		// Given: a complete endpoint whose status is disabled
		serveEndpoints([endpoint({ status: 'disabled', enabled_events: [...required] })])
		// When: the URL is checked
		const check = await checkStripeWebhook(fake, ENDPOINT_URL)
		// Then: it is found but not enabled
		expect(check).toMatchObject({ found: true, enabled: false })
	})
})
