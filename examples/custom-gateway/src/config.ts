/**
 * @description Acme Pay installed in billing. The catalog sells a coin pack in naira, and the plugin
 * takes Acme as its only gateway, with reconcile runs for notices that never arrive. The host here
 * is the plugin's test host (`payload-payments/plugin/testing`), which stands in for an app's own
 * users and accounts; `examples/credits-and-meters` shows a real host. In an app, the wiring is the
 * same two options: `payments: [acmePay({ secretKey })]` and `reconcile: { secret }`.
 */

import type { Config, SanitizedConfig } from 'payload'
import { defineBilling } from 'payload-payments'
import { testHostConfig } from 'payload-payments/plugin/testing'

import { acmePay } from './acme-pay.js'
import type { AcmeSettings } from './acme-pay.js'

/** @description Coins sold in naira, the currency Acme charges. */
export const catalog = defineBilling({
	id: 'acme_example',
	accounts: ['personal'],
	currency: 'ngn',
	meters: {},
	plans: { free: { label: 'Free', grants: {}, limits: {} } },
	creditPacks: { coins: { label: '100 coins', price: 750_000, credits: 100 } },
})

/** @description What the Acme example is built from. */
export interface AcmeExampleOptions {
	readonly db: Config['db']
	readonly acme: AcmeSettings
	/** @description The bearer secret a scheduler sends to `/api/billing/payments/reconcile`. */
	readonly reconcileSecret: string
}

export async function acmeExampleConfig(options: AcmeExampleOptions): Promise<SanitizedConfig> {
	return testHostConfig({
		catalog,
		db: options.db,
		payments: [acmePay(options.acme)],
		reconcile: { secret: options.reconcileSecret },
	})
}
