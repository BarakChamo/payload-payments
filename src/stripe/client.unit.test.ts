/**
 * @description Behavior tests for the shared Stripe client factory: its timeout and retry defaults
 * and the settings that replace them, read back from the client.
 */

import { describe, expect, it } from 'vitest'

import { stripeClient } from './index.js'

describe('stripeClient', () => {
	it('should time out after 20 seconds and retry once by default', () => {
		// Given: settings with only a secret key
		// When: the client is built
		const client = stripeClient({ secretKey: 'sk_test_fixture' })
		// Then: the defaults apply
		expect([client.getApiField('timeout'), client.getApiField('maxNetworkRetries')]).toStrictEqual([
			20_000, 1,
		])
	})

	it('should take the timeout and retries the host sets', () => {
		// Given: a host that wants a shorter timeout and no retries
		// When: the client is built
		const client = stripeClient({
			secretKey: 'sk_test_fixture',
			timeoutMs: 5000,
			maxNetworkRetries: 0,
		})
		// Then: those apply
		expect([client.getApiField('timeout'), client.getApiField('maxNetworkRetries')]).toStrictEqual([
			5000, 0,
		])
	})
})
