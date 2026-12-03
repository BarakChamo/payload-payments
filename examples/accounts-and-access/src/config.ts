/**
 * @description Billing installed into a host that decides every name. Organizations are the billing
 * accounts. The ledger, balances, payments and packs live under the host's own slugs, and payments
 * gain an internal note and sit in the Finance group. The routes are served under `/api/money`, and
 * the rest of billing's admin sits in a "Money" group. Overrides may add to billing's collections
 * but may not drop its fields or change a slug; the plugin refuses both at startup.
 */

import { buildConfig } from 'payload'
import type { Config, SanitizedConfig } from 'payload'
import { defineBilling } from 'payload-payments'
import type { PaymentGateway } from 'payload-payments/gateway'
import { billingPlugin } from 'payload-payments/plugin'

import { OrganizationMembers, Organizations, Users } from './collections.js'
import { organizationAccounts, staffAccess } from './ports.js'

/** @description Credits for organizations, with a reason finance gives for goodwill adjustments. */
export const catalog = defineBilling({
	id: 'teams_example',
	accounts: ['team'],
	currency: 'usd',
	meters: { seat_hour: { credits: 1, label: 'Seat hours', unit: 'hour' } },
	plans: { free: { label: 'Free', grants: {}, limits: {} } },
	creditPacks: { team: { label: '500 credits', price: 2500, credits: 500 } },
	reasons: { goodwill: 'Goodwill credit' },
})

/** @description The slugs this host chose for billing's collections. */
export const SLUGS = {
	ledger: 'credit-ledger',
	balances: 'credit-balances',
	payments: 'payment-records',
	creditPacks: 'packs',
} as const

/** @description Builds the example over a database and the gateways that sell its packs. */
export async function teamsExampleConfig(
	db: Config['db'],
	payments: readonly PaymentGateway[] = [],
): Promise<SanitizedConfig> {
	return buildConfig({
		admin: { user: Users.slug },
		collections: [Users, Organizations, OrganizationMembers],
		db,
		plugins: [
			billingPlugin({
				catalog,
				accounts: organizationAccounts,
				access: staffAccess,
				hosts: ['localhost'],
				payments,
				endpoints: { basePath: '/money' },
				admin: { group: 'Money' },
				collections: {
					ledger: { slug: SLUGS.ledger },
					balances: { slug: SLUGS.balances },
					creditPacks: { slug: SLUGS.creditPacks },
					payments: {
						slug: SLUGS.payments,
						overrides: (defaults) => ({
							...defaults,
							admin: { ...defaults.admin, group: 'Finance' },
							fields: [...defaults.fields, { name: 'internalNote', type: 'textarea' }],
						}),
					},
				},
			}),
		],
		secret: 'teams-example-secret',
		telemetry: false,
	})
}
