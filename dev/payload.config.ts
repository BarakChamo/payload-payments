/**
 * @description The local development and e2e app: Payload's admin with billing installed over plain
 * account collections, the deterministic `dev_pay` gateway, reconcile behind a secret, and a seeded
 * staff user and customer. SQLite file database; no containers and no provider keys.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { buildConfig } from 'payload'
import { billingPlugin } from 'payload-payments/plugin'

import { catalog, seedPacks } from './catalog.js'
import { AccountMembers, Accounts, Users, devAccess, devAccounts } from './helpers/accounts.js'
import { devCustomer, devUser } from './helpers/credentials.js'
import { envOr, loadDevEnv } from './helpers/env.js'
import { devPay, devPayEndpoint } from './helpers/gateway.js'

const dirname = path.dirname(fileURLToPath(import.meta.url))

loadDevEnv()
process.env['ROOT_DIR'] = envOr('ROOT_DIR', dirname)

/** @description The secret a scheduler sends to reconcile in the dev app. */
export const DEV_CRON_SECRET = process.env['CRON_SECRET'] ?? 'dev-cron-secret'

const databaseUrl = envOr(
	'DATABASE_URL',
	`file:${path.resolve(dirname, envOr('DEV_DB_FILE', 'dev.db'))}`,
)

export default buildConfig({
	admin: {
		autoLogin:
			process.env['DEV_AUTOLOGIN'] === '0'
				? false
				: { email: devUser.email, password: devUser.password },
		importMap: { baseDir: path.resolve(dirname) },
		user: 'users',
	},
	collections: [Users, Accounts, AccountMembers],
	db: sqliteAdapter({
		client: {
			url: databaseUrl,
		},
	}),
	endpoints: [devPayEndpoint],
	onInit: async (payload) => {
		for (const [person, role] of [
			[devUser, 'admin'],
			[devCustomer, 'user'],
		] as const) {
			const { totalDocs } = await payload.count({
				collection: 'users',
				overrideAccess: true,
				where: { email: { equals: person.email } },
			})
			if (totalDocs === 0) {
				await payload.create({
					collection: 'users',
					data: { ...person, role },
					overrideAccess: true,
				})
			}
		}
	},
	plugins: [
		billingPlugin({
			access: devAccess,
			accounts: devAccounts,
			admin: { accountView: true },
			catalog,
			hosts: ['localhost', 'localhost:*', '*.localhost', '*.localhost:*'],
			payments: [devPay.gateway],
			reconcile: { secret: DEV_CRON_SECRET },
			seedPacks,
		}),
	],
	secret: envOr('PAYLOAD_SECRET', 'dev-secret-change-me'),
	telemetry: false,
	// The generated types stay local: declaring them on 'payload' would retype the plugin's own sources.
	typescript: { declare: false, outputFile: path.resolve(dirname, 'payload-types.ts') },
})
