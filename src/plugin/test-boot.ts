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
import { createTestDatabase } from './test-db.js'
import { USER_HEADER } from './testing/accounts.js'
import { testHostConfig } from './testing/host.js'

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
		}),
	})
	cleanups.set(payload, database.cleanup)
	return payload
}

/** @description A Postgres adapter's connection pool, when the adapter has one. */
interface PooledAdapter {
	readonly pool?: { readonly ended?: boolean; readonly end: () => Promise<void> }
}

/**
 * @description Destroys a test boot and removes its database. Payload 3's Postgres `destroy` leaves
 * its pool open, and stopping the server under an open pool raises an unhandled admin-shutdown
 * error, so the pool is ended here when it is still open.
 */
export async function closeTestPayload(payload: Payload): Promise<void> {
	await payload.destroy()
	const { pool } = payload.db as PooledAdapter
	if (pool !== undefined && pool.ended !== true) {
		await pool.end()
	}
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
