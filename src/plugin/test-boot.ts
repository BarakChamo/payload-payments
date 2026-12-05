/**
 * @description Booting the plugin's test host for a suite: one Payload per file on the database
 * `TEST_DB` selects, with the payment gateways, subscription provider and reconcile the suite
 * needs, a clean shutdown, and signed-in test users.
 */

import { getPayload } from 'payload'
import type { Payload } from 'payload'

import type { PaymentGateway } from '../gateway/index.js'
import type { BillingCatalog, CreditPackInput } from '../index.js'
import type { ReconcileOptions } from './endpoint-support.js'
import { fixedRates } from './rates.js'
import type { SubscriptionProvider } from './subscription-provider.js'
import { createTestDatabase, releaseConnections } from './test-db.js'
import { USER_HEADER } from './testing/accounts.js'
import { testHostConfig } from './testing/host.js'
import type { TestHostOptions } from './testing/host.js'

/** @description How each boot's database is removed when the boot is closed. */
const cleanups = new WeakMap<Payload, () => Promise<void>>()

/**
 * @description One Payload boot of the plugin's test host on the database `TEST_DB` selects. Each
 * file boots once, because Payload pushes the schema once per process.
 */
export async function testPayload(
	billing: BillingCatalog,
	options: {
		readonly payments?: readonly PaymentGateway[]
		readonly reconcile?: ReconcileOptions
		readonly seedPacks?: readonly CreditPackInput[]
		readonly subscriptions?: SubscriptionProvider
		/** @description The host's own collections, endpoints and boot step. */
		readonly host?: TestHostOptions['host']
		/** @description Collections whose writes billing charges for. */
		readonly charges?: TestHostOptions['charges']
		/** @description What an early fraud warning does to its payment. */
		readonly fraudWarnings?: TestHostOptions['fraudWarnings']
	} = {},
): Promise<Payload> {
	const database = await createTestDatabase()
	const payload = await getPayload({
		config: await testHostConfig({
			catalog: billing,
			db: database.adapter,
			payments: options.payments,
			reconcile: options.reconcile,
			rates: fixedRates('test-rates', { ghs: 15.5 }),
			seedPacks: options.seedPacks,
			subscriptions: options.subscriptions,
			host: options.host,
			charges: options.charges,
			fraudWarnings: options.fraudWarnings,
		}),
	})
	cleanups.set(payload, database.cleanup)
	return payload
}

/** @description Destroys a test boot, closes its database connections and removes its database. */
export async function closeTestPayload(payload: Payload): Promise<void> {
	await payload.destroy()
	await releaseConnections(payload.db)
	await cleanups.get(payload)?.()
}

/** @description A user of the test host and the headers that sign them in. */
export async function testUser(
	payload: Payload,
	name: string,
	role: 'user' | 'admin' | 'service' | 'finance' = 'user',
) {
	const created = await payload.create({
		collection: 'users',
		data: { name, role },
		overrideAccess: true,
	})
	const id = String(created.id)
	return { id, name, headers: { [USER_HEADER]: id } }
}
