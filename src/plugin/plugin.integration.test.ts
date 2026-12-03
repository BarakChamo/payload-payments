/**
 * @description Proves the billing plugin boots inside a host and leaves the host intact: the host's
 * own boot step runs before billing seeds its packs, the host's endpoints keep answering beside
 * billing's, and billing reads its accounts and access through the host's ports.
 */

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { getPayload, handleEndpoints } from 'payload'
import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { defineBilling } from '../index.js'
import { testUser } from './credits-test-support.js'
import { testHostConfig } from './testing/host.js'

const catalog = defineBilling({
	id: 'host',
	accounts: ['personal'],
	currency: 'usd',
	meters: {},
	plans: { free: { label: 'Free', grants: { credits: 5 }, limits: {} } },
})
/** @description What the host's boot step saw: how many credit packs existed when it ran. */
const seen: number[] = []
let payload: Payload

beforeAll(async () => {
	payload = await getPayload({
		config: await testHostConfig({
			catalog,
			db: sqliteAdapter({ client: { url: ':memory:' } }),
			seedPacks: [{ key: 'starter', label: 'Starter', credits: 10, price: 100 }],
			host: {
				onInit: async (booted) => {
					const packs = await booted.count({
						collection: 'billing-credit-packs',
						overrideAccess: true,
					})
					seen.push(packs.totalDocs)
				},
				endpoints: [{ path: '/health', method: 'get', handler: () => Response.json({ ok: true }) }],
			},
		}),
	})
})

afterAll(async () => {
	await payload.destroy()
})

async function get(path: string, headers: Record<string, string> = {}) {
	const request = new Request(`http://localhost/api${path}`, {
		headers: { host: 'localhost', ...headers },
	})
	const response = await handleEndpoints({ config: payload.config, request })
	const body: unknown = await response.json()
	return { status: response.status, body }
}

describe('billing plugin in a host', () => {
	it('should run the host’s boot step before seeding its packs', async () => {
		// Given: a host whose boot step counts packs, and one seed pack
		// When: Payload booted
		const after = await payload.count({ collection: 'billing-credit-packs', overrideAccess: true })
		// Then: the host's step ran once, before the seed pack existed
		expect([seen, after.totalDocs]).toStrictEqual([[0], 1])
	})

	it('should answer the host’s endpoints beside billing’s', async () => {
		// Given: the booted host
		// When: its own endpoint and billing's catalog are requested
		const [health, catalogResponse] = await Promise.all([get('/health'), get('/billing/catalog')])
		// Then: both answer
		expect(health).toStrictEqual({ status: 200, body: { ok: true } })
		expect(catalogResponse).toMatchObject({
			status: 200,
			body: { creditPacks: [{ key: 'starter' }] },
		})
	})

	it('should resolve the caller’s account through the host’s accounts port', async () => {
		// Given: a user the host signs in by header, and a request with no user
		const user = await testUser(payload, 'Ada')
		// When: each asks for their billing accounts
		const [signedIn, anonymous] = await Promise.all([
			get('/billing/accounts', user.headers),
			get('/billing/accounts'),
		])
		// Then: the user gets their personal account on the free plan, and nobody else gets anything
		expect(signedIn).toMatchObject({
			status: 200,
			body: { accounts: [{ type: 'personal', plan: 'free' }] },
		})
		expect(anonymous.status).toBe(401)
	})

	it('should apply the host’s access port to billing data', async () => {
		// Given: an ordinary user and a staff member
		const reader = await testUser(payload, 'Grace')
		const staff = await testUser(payload, 'Margaret', 'admin')
		// When: each reads the credit ledger over REST
		const [allowed, refused] = await Promise.all([
			get('/billing-ledger', staff.headers),
			get('/billing-ledger', reader.headers),
		])
		// Then: staff read it and the ordinary user is refused
		expect([allowed.status, refused.status]).toStrictEqual([200, 403])
	})
})
