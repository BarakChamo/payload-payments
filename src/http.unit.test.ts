/** @description Verifies the credit-pack command shared by the web client and Payload. */

import { describe, expect, it } from 'vitest'

import { defineBilling } from './catalog.js'
import {
	billingSchemas,
	publicCatalog,
	checkoutRequestSchema,
	checkoutResponseSchema,
} from './http.js'

describe('credit-pack checkout contract', () => {
	it('accepts a numeric Payload id and gives the handler a string id', () => {
		// Given a customer with a numeric account id
		const input = { accountId: 13, pack: 'boost' }
		// When the HTTP command is decoded
		const checkout = checkoutRequestSchema.parse(input)
		// Then the handler can match the account against string membership ids
		expect(checkout).toStrictEqual({ accountId: '13', pack: 'boost' })
	})

	it('rejects a checkout response with a missing destination', () => {
		// Given an incomplete upstream response
		const body = { url: '' }
		// When the checkout destination is decoded
		const result = checkoutResponseSchema.safeParse(body)
		// Then the client cannot return an unusable redirect
		expect(result.success).toBe(false)
	})
})

describe('catalog-bound wire contract', () => {
	it('refuses an unknown tier received by a product client', () => {
		const product = defineBilling({
			id: 'demo',
			accounts: ['personal'],
			currency: 'usd',
			meters: { run: { label: 'Run', unit: 'run', credits: 1 } },
			plans: { free: { label: 'Free', grants: { credits: 1 }, limits: {} } },
		})
		const publicView = publicCatalog(product, [])
		expect(
			billingSchemas(product).catalog.safeParse({
				...publicView,
				plans: [{ ...publicView.plans[0], key: 'other' }],
			}).success,
		).toBe(false)
	})
})

describe('publicCatalog', () => {
	it('lists each pack’s lots with their credit type’s label and expiry', () => {
		// Given: a catalog whose bonus credits expire after 30 days, and a pack of both types
		const product = defineBilling({
			id: 'demo',
			accounts: ['personal'],
			currency: 'usd',
			creditTypes: {
				paid: { label: 'Coins', priority: 2 },
				bonus: { label: 'Bonus coins', priority: 1, expiresAfterDays: 30 },
			},
			bonusCreditType: 'bonus',
			creditPacks: { boost: { label: 'Boost', credits: 100, bonus: 20, price: 499 } },
			meters: {},
			plans: { free: { label: 'Free', grants: {}, limits: {} } },
		})
		// When: the packs on sale are projected for clients
		const [pack] = publicCatalog(product, Object.values(product.creditPacks)).creditPacks
		// Then: the total and each lot carry what a storefront shows
		expect(pack).toMatchObject({
			key: 'boost',
			credits: 120,
			grants: [
				{ type: 'paid', label: 'Coins', credits: 100, expiresAfterDays: null },
				{ type: 'bonus', label: 'Bonus coins', credits: 20, expiresAfterDays: 30 },
			],
		})
	})
})
