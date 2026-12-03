/**
 * @description The example's Payload config, as a factory over the database and the payment
 * gateways, so production (`payload.config.ts`) and the example's test build the same app. The
 * host keeps its own users and accounts; `billingPlugin` adds the ledger, balances, payments and
 * packs, and the `/api/billing/*` routes.
 */

import { buildConfig } from 'payload'
import type { Config, SanitizedConfig } from 'payload'
import type { PaymentGateway } from 'payload-payments/gateway'
import { billingPlugin } from 'payload-payments/plugin'

import { access, accounts } from './accounts.js'
import { catalog } from './catalog.js'
import { Accounts, Users } from './collections.js'

/** @description What differs between deployments of the example. */
export interface CreditsExampleOptions {
	readonly db: Config['db']
	/** @description The gateways credit packs are sold through. */
	readonly payments: readonly PaymentGateway[]
	/** @description Hosts a checkout may return to. */
	readonly hosts?: readonly string[]
	readonly secret?: string
}

export async function creditsExampleConfig(
	options: CreditsExampleOptions,
): Promise<SanitizedConfig> {
	return buildConfig({
		admin: { user: Users.slug },
		collections: [Users, Accounts],
		db: options.db,
		plugins: [
			billingPlugin({
				catalog,
				accounts,
				access,
				hosts: options.hosts ?? ['localhost'],
				payments: options.payments,
			}),
		],
		secret: options.secret ?? 'credits-example-secret',
		telemetry: false,
	})
}
