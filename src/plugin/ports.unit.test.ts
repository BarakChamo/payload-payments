/**
 * @description Finding the billing plugin in a config. A bundler may load the plugin twice, once for
 * the config and once for an admin view, so the context one copy stored must be recognized by the
 * other: it is known by its brand, not by which copy's class made it.
 */

import { describe, expect, it } from 'vitest'

import { defineBilling } from '../catalog.js'
import { BillingContext, CONTEXT_KEY, catalogOf } from './ports.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { testAccounts } from './testing/accounts.js'
import { testAccess } from './testing/host.js'

const catalog = defineBilling({
	accounts: ['personal'],
	currency: 'usd',
	id: 'ports',
	meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
	plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
})

/** @description A config holding `context` where the plugin keeps it. */
const holding = (context: unknown) => ({ config: { custom: { [CONTEXT_KEY]: context } } })

describe('catalogOf', () => {
	it('should find a context made by another copy of the plugin', () => {
		// Given: a context from this copy, and its fields copied onto an object no class of ours made,
		// as another module copy's instance looks from here
		const context = new BillingContext(testAccounts, testAccess, DEFAULT_SLUGS, undefined, catalog)
		const otherCopy: Record<PropertyKey, unknown> = {}
		for (const key of Reflect.ownKeys(context)) {
			Reflect.set(otherCopy, key, Reflect.get(context, key))
		}
		// When: billing reads the catalog from configs holding each
		const found = [catalogOf(holding(context)), catalogOf(holding(otherCopy))]
		// Then: both are the plugin's
		expect(found).toStrictEqual([catalog, catalog])
	})

	it('should refuse a config without the plugin', () => {
		// Given: a config with nothing there, and one with a look-alike that lacks the brand
		const lookAlike = { accounts: {}, access: {}, slugs: {}, catalog }
		// When/Then: billing says the plugin is not installed
		expect(() => catalogOf(holding(undefined))).toThrow(/not installed/u)
		expect(() => catalogOf(holding(lookAlike))).toThrow(/not installed/u)
	})
})
