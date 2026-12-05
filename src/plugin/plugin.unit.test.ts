/**
 * @description Behavior tests for installing the billing plugin into a host config: what it adds,
 * what of the host's it keeps, and the configurations it refuses. Booting a host is proven in
 * `plugin.integration.test.ts`.
 */

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import type { CollectionConfig, Config, Field } from 'payload'
import { describe, expect, it } from 'vitest'

import { testGateway } from '../gateway/testing/index.js'
import { defineBilling } from '../index.js'
import { billingPlugin } from './plugin.js'
import { accountsOf } from './ports.js'
import { testAccounts } from './testing/accounts.js'
import { testAccess } from './testing/host.js'

const catalog = defineBilling({
	id: 'plugin',
	accounts: ['personal'],
	currency: 'usd',
	meters: {},
	plans: { free: { label: 'Free', grants: { credits: 0 }, limits: {} } },
})
const options = { catalog, accounts: testAccounts, access: testAccess, hosts: ['localhost'] }

/** @description A host config with its own collection, endpoint and custom settings. */
function hostConfig(): Config {
	return {
		collections: [{ slug: 'posts', fields: [] }],
		endpoints: [{ path: '/health', method: 'get', handler: () => Response.json({ ok: true }) }],
		custom: { theme: 'dark' },
		secret: 'plugin-test',
		// Adapters connect only when Payload initializes, which these tests never do.
		db: sqliteAdapter({ client: { url: ':memory:' } }),
	}
}

/** @description The collection an `account` relationship field points at, if this is one. */
function accountRelation(field: Field): readonly unknown[] {
	if (!('name' in field) || field.name !== 'account' || !('relationTo' in field)) {
		return []
	}
	return [field.relationTo]
}

/** @description Every collection an `account` relationship in the config points at. */
function accountRelations(config: Config): readonly unknown[] {
	return (config.collections ?? []).flatMap((collection) =>
		collection.fields.flatMap(accountRelation),
	)
}

/** @description A collection without one of its top-level fields. */
function withoutField(collection: CollectionConfig, name: string): CollectionConfig {
	const fields = collection.fields.filter((field) => !('name' in field) || field.name !== name)
	return { ...collection, fields }
}

describe('billingPlugin', () => {
	it('should add the billing collections and endpoints and keep the host’s own', async () => {
		// Given: a host with a posts collection, a health endpoint and custom settings
		const host = hostConfig()
		// When: the plugin is applied
		const config = await billingPlugin(options)(host)
		// Then: billing's collections and endpoints follow the host's, which are untouched
		expect(config.collections?.map((collection) => collection.slug)).toStrictEqual([
			'posts',
			'billing-ledger',
			'billing-balances',
			'billing-payments',
			'billing-credit-packs',
			'billing-paid-periods',
			'billing-access-grants',
			'billing-customers',
			'billing-subscriptions',
		])
		expect(config.endpoints?.[0]?.path).toBe('/health')
		expect(config.endpoints?.map((endpoint) => endpoint.path)).toContain('/billing/accounts')
		expect(config.custom?.['theme']).toBe('dark')
	})

	it('should point every billing account relationship at the host’s account collection', async () => {
		// Given: a host whose accounts live in `accounts`
		// When: the plugin is applied
		const config = await billingPlugin(options)(hostConfig())
		// Then: each billing collection relates to that collection
		const relations = accountRelations(config)
		expect(new Set(relations)).toStrictEqual(new Set(['accounts']))
	})

	it('should refuse two gateways with the same name, and one named like manual payments', () => {
		// Given: two gateways named alike, and one named `manual`
		const twice = [testGateway().gateway, testGateway().gateway]
		const manual = [testGateway({ provider: 'manual' }).gateway]
		// When / Then: the plugin refuses each configuration, naming the duplicate
		expect(() => billingPlugin({ ...options, payments: twice })).toThrow(
			'Payment provider names repeat: test_gateway.',
		)
		expect(() => billingPlugin({ ...options, payments: manual })).toThrow(
			'Payment provider names repeat: manual.',
		)
	})

	it('should install the collections but no endpoints when disabled', async () => {
		// Given: a host that turns billing off
		// When: the plugin is applied
		const config = await billingPlugin({ ...options, disabled: true })(hostConfig())
		// Then: the schema still has billing's collections, and only the host's endpoint is served
		expect(config.collections).toHaveLength(9)
		expect(config.endpoints?.map((endpoint) => endpoint.path)).toStrictEqual(['/health'])
	})

	it('should refuse an override that drops a billing field', () => {
		// Given: an override that removes the ledger's account relationship
		const collections = {
			ledger: {
				overrides: (defaults: CollectionConfig) => withoutField(defaults, 'account'),
			},
		}
		// When / Then: the plugin refuses, naming the collection and the field
		expect(() => billingPlugin({ ...options, collections })).toThrow(
			'The ledger override dropped billing fields: account.',
		)
	})

	it('should accept an override that only lays billing fields out in tabs, rows and collapsibles', async () => {
		// Given: an override that moves every ledger field into a collapsible inside an unnamed tab,
		// with the account in a row of its own
		const [first, ...rest] =
			(await billingPlugin(options)(hostConfig())).collections?.find(
				(collection) => collection.slug === 'billing-ledger',
			)?.fields ?? []
		if (first === undefined) {
			throw new Error('The ledger has fields.')
		}
		const collections = {
			ledger: {
				overrides: (defaults: CollectionConfig): CollectionConfig => ({
					...defaults,
					fields: [
						{ type: 'row', fields: [first] },
						{
							type: 'tabs',
							tabs: [
								{ label: 'Entry', fields: [{ type: 'collapsible', label: 'All', fields: rest }] },
							],
						},
					],
				}),
			},
		}
		// When: the plugin is applied
		const config = await billingPlugin({ ...options, collections })(hostConfig())
		// Then: the laid-out ledger is installed
		expect(config.collections?.map((collection) => collection.slug)).toContain('billing-ledger')
	})

	it('should refuse an override that moves a billing field into a named group', () => {
		// Given: an override that nests the ledger key under a `meta` group, changing its data path
		const collections = {
			ledger: {
				overrides: (defaults: CollectionConfig): CollectionConfig => {
					const key = defaults.fields.find((field) => 'name' in field && field.name === 'key')
					if (key === undefined) {
						throw new Error('The ledger has a key.')
					}
					return {
						...withoutField(defaults, 'key'),
						fields: [
							...withoutField(defaults, 'key').fields,
							{ name: 'meta', type: 'group', fields: [key] },
						],
					}
				},
			},
		}
		// When / Then: the plugin refuses, naming the field
		expect(() => billingPlugin({ ...options, collections })).toThrow(
			'The ledger override dropped billing fields: key.',
		)
	})

	it('should refuse an override that drops a unique constraint billing relies on', () => {
		// Given: an override that makes payment references non-unique
		const collections = {
			payments: {
				overrides: (defaults: CollectionConfig): CollectionConfig => ({
					...defaults,
					fields: defaults.fields.map((field) =>
						'name' in field && field.name === 'reference' ? { ...field, unique: false } : field,
					),
				}),
			},
		}
		// When / Then: the plugin refuses, naming the collection and the field
		expect(() => billingPlugin({ ...options, collections })).toThrow(
			'The payments override removed the unique constraint on: reference.',
		)
	})

	it('should run billing’s hooks after the host’s, even when an override replaces them', async () => {
		// Given: one override that replaces the ledger's hooks, and one that appends to the packs'
		const hostHook = ({ data }: { data: Record<string, unknown> }) => data
		let ledgerHooks: readonly unknown[] = []
		let packHooks: readonly unknown[] = []
		const collections = {
			ledger: {
				overrides: (defaults: CollectionConfig): CollectionConfig => {
					ledgerHooks = defaults.hooks?.beforeChange ?? []
					return { ...defaults, hooks: { beforeChange: [hostHook] } }
				},
			},
			creditPacks: {
				overrides: (defaults: CollectionConfig): CollectionConfig => {
					packHooks = defaults.hooks?.beforeChange ?? []
					const beforeChange = [...(defaults.hooks?.beforeChange ?? []), hostHook]
					return { ...defaults, hooks: { ...defaults.hooks, beforeChange } }
				},
			},
		}
		// When: the plugin is applied
		const config = await billingPlugin({ ...options, collections })(hostConfig())
		// Then: each collection runs the host's hook first and billing's own last, once
		const hooksOf = (slug: string) =>
			config.collections?.find((collection) => collection.slug === slug)?.hooks?.beforeChange
		expect(ledgerHooks).toHaveLength(1)
		expect(hooksOf('billing-ledger')).toStrictEqual([hostHook, ...ledgerHooks])
		expect(hooksOf('billing-credit-packs')).toStrictEqual([hostHook, ...packHooks])
	})

	it('should refuse an override that renames the collection', () => {
		// Given: an override that changes the payments slug
		const collections = {
			payments: {
				overrides: (defaults: CollectionConfig) => ({ ...defaults, slug: 'orders' }),
			},
		}
		// When / Then: the plugin refuses and points at the slug option
		expect(() => billingPlugin({ ...options, collections })).toThrow(
			'The payments override changed its slug; set collections.payments.slug instead.',
		)
	})

	it('should name the missing plugin when billing code runs without it', () => {
		// Given: a Payload instance whose config never installed the plugin
		const bare = { config: { custom: {} } }
		// When / Then: reaching the accounts port fails with a programmer error
		expect(() => accountsOf(bare)).toThrow('The billing plugin is not installed in this config.')
	})
})
