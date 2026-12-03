/**
 * @description Test-only helpers the example suites share, and nothing an example's own code needs:
 * booting an example's config on the throwaway database `TEST_DB` selects, closing it cleanly, and a
 * `fetch` that answers from the booted Payload's endpoints, so `createBillingClient` and HTTP calls
 * run exactly as they would against a deployment.
 */

import { getPayload, handleEndpoints } from 'payload'
import type { Config, Payload, SanitizedConfig } from 'payload'

import { createTestDatabase } from '../src/plugin/test-db.js'

/** @description The origin every example suite calls, which each example lists in `hosts`. */
export const ORIGIN = 'http://localhost'

/** @description How each boot's database is removed when the boot is closed. */
const cleanups = new WeakMap<Payload, () => Promise<void>>()

/**
 * @description Boots an example's config factory on the database `TEST_DB` selects. Boot once per
 * file: Payload caches its instance and pushes the schema once per process.
 */
export async function bootExample(
	config: (db: Config['db']) => Promise<SanitizedConfig>,
): Promise<Payload> {
	const database = await createTestDatabase()
	const payload = await getPayload({ config: await config(database.adapter) })
	cleanups.set(payload, database.cleanup)
	return payload
}

/** @description A Postgres adapter's pool, which Payload 3's `destroy` leaves open. */
interface PooledAdapter {
	readonly pool?: { readonly ended?: boolean; readonly end: () => Promise<void> }
}

/** @description Destroys an example's boot and removes its database. */
export async function closeExample(payload: Payload): Promise<void> {
	await payload.destroy()
	const { pool } = payload.db as PooledAdapter
	if (pool !== undefined && pool.ended !== true) {
		await pool.end()
	}
	await cleanups.get(payload)?.()
}

/**
 * @description A `fetch` answered by the booted Payload's endpoints, sending `headers` with every
 * request, as a browser on the same origin would send its session.
 */
export function endpointFetch(
	payload: Payload,
	headers: Readonly<Record<string, string>> = {},
): typeof fetch {
	return async (input, init) => {
		const request = new Request(input instanceof Request ? input : String(input), init)
		request.headers.set('host', 'localhost')
		request.headers.set('origin', ORIGIN)
		for (const [name, value] of Object.entries(headers)) {
			request.headers.set(name, value)
		}
		return handleEndpoints({ config: payload.config, request })
	}
}

/** @description Posts a provider's notice to billing's notice route, as the provider would. */
export async function deliverNotice(
	payload: Payload,
	path: string,
	notice: { readonly headers: Headers; readonly body: string },
): Promise<number> {
	const response = await endpointFetch(payload, Object.fromEntries(notice.headers))(
		`${ORIGIN}${path}`,
		{ method: 'POST', body: notice.body },
	)
	return response.status
}
