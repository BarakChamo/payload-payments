/**
 * @description A minimal Payload host for testing the billing plugin in isolation: users who sign
 * in by header, accounts and memberships in plain collections, and the plugin installed over test
 * ports. It needs no auth library and no payment provider, so billing's
 * behavior is proven apart from any product. Callers pass the database adapter.
 */

import { buildConfig } from 'payload'
import type { Config, CollectionConfig, PayloadRequest, SanitizedConfig } from 'payload'
import { z } from 'zod'

import { billingPlugin } from '../plugin.js'
import type { BillingPluginOptions } from '../plugin.js'
import { roleAccess } from '../ports.js'
import type { BillingAccess } from '../ports.js'
import { USER_HEADER, testAccounts } from './accounts.js'
import { withoutAuthorship } from '../authorship.js'

const ROLES = ['user', 'admin', 'service', 'finance'] as const

const userDoc = z.object({ role: z.string().nullish() })

const usersCollection: CollectionConfig = {
	slug: 'users',
	auth: {
		disableLocalStrategy: true,
		strategies: [
			{
				name: 'test-header',
				authenticate: async ({ headers, payload }) => {
					const id = headers.get(USER_HEADER)
					const user =
						id === null
							? null
							: await payload.findByID({
									collection: 'users',
									id,
									depth: 0,
									disableErrors: true,
									overrideAccess: true,
								})
					return { user: user === null ? null : { ...user, collection: 'users' } }
				},
			},
		],
	},
	fields: [
		{ name: 'name', type: 'text' },
		{ name: 'role', type: 'select', options: [...ROLES], defaultValue: 'user', required: true },
	],
	versions: false,
	...withoutAuthorship,
}

/** @description Accounts with serial ids, or with text ids the collection assigns on create. */
function accountsCollection(ids: 'number' | 'text'): CollectionConfig {
	return {
		slug: 'accounts',
		fields: [
			...(ids === 'text'
				? [{ name: 'id', type: 'text' as const, defaultValue: () => crypto.randomUUID() }]
				: []),
			{ name: 'name', type: 'text', required: true },
			{ name: 'personalFor', type: 'text', unique: true },
		],
		versions: false,
		...withoutAuthorship,
	}
}

const membersCollection: CollectionConfig = {
	slug: 'account-members',
	fields: [
		{ name: 'account', type: 'relationship', relationTo: 'accounts', required: true },
		{ name: 'user', type: 'relationship', relationTo: 'users', required: true },
		{ name: 'role', type: 'text', required: true },
	],
	versions: false,
	...withoutAuthorship,
}

const roleOf = (req: PayloadRequest) =>
	req.user === null ? undefined : userDoc.safeParse(req.user).data?.role

/** @description The access port over the test host's `role` field. */
export const testAccess: BillingAccess = roleAccess({
	staff: (req) => ['admin', 'service'].includes(roleOf(req) ?? ''),
	admin: (req) => roleOf(req) === 'admin',
	service: (req) => roleOf(req) === 'service',
})

/** @description What a test host is built from: the plugin's options, less the test accounts. */
export type TestHostOptions = Omit<BillingPluginOptions, 'accounts' | 'access' | 'hosts'> & {
	readonly db: Config['db']
	readonly hosts?: readonly string[]
	/** @description The access port; the test roles by default. */
	readonly access?: BillingAccess
	/** @description The account collection's id type; serial by default. */
	readonly accountIds?: 'number' | 'text'
	/** @description The host's own boot step and endpoints, which the plugin must keep. */
	readonly host?: Pick<Config, 'onInit' | 'endpoints' | 'collections' | 'jobs'> | undefined
}

/** @description A Payload config with the billing plugin over the test ports. */
export async function testHostConfig(options: TestHostOptions): Promise<SanitizedConfig> {
	const { db, hosts, host, access, accountIds, ...plugin } = options
	return buildConfig({
		...host,
		admin: { user: 'users' },
		collections: [
			usersCollection,
			accountsCollection(accountIds ?? 'number'),
			membersCollection,
			...(host?.collections ?? []),
		],
		db,
		plugins: [
			billingPlugin({
				...plugin,
				accounts: testAccounts,
				access: access ?? testAccess,
				hosts: hosts ?? ['localhost'],
			}),
		],
		secret: 'billing-test-host-secret',
		telemetry: false,
	})
}
