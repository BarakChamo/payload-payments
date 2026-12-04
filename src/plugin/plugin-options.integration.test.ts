/**
 * @description Proves a host can configure billing as it configures any Payload plugin: a renamed
 * ledger and endpoint base path that billing follows, an override that adds a field and changes the
 * admin settings, accounts with text ids, and access rules by capability rather than by role.
 */

import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { getPayload, handleEndpoints } from 'payload'
import type { CollectionConfig, Payload, PayloadRequest } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { defineBilling } from '../index.js'
import { testUser } from './credits-test-support.js'
import { roleAccess } from './ports.js'
import { testHostConfig } from './testing/host.js'

const catalog = defineBilling({
	id: 'options',
	accounts: ['personal'],
	currency: 'usd',
	meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
	plans: { free: { label: 'Free', grants: { credits: 5 }, limits: {} } },
})

const roleOf = (req: PayloadRequest) =>
	z.object({ role: z.string() }).safeParse(req.user).data?.role ?? ''

/** @description Finance takes and refunds payments but cannot read billing records. */
const access = {
	...roleAccess({
		staff: (req: PayloadRequest) => roleOf(req) === 'admin',
		admin: (req: PayloadRequest) => roleOf(req) === 'admin',
		service: (req: PayloadRequest) => roleOf(req) === 'service',
	}),
	payments: (req: PayloadRequest) => ['admin', 'finance'].includes(roleOf(req)),
}

const accountRow = z.object({ id: z.string() })
const accountsBody = z.object({ accounts: z.array(accountRow) })
const ledgerRow = z.object({ account: z.string() })

/** @description The names of a collection's top-level fields. */
const fieldNames = (collection: CollectionConfig | undefined) =>
	(collection?.fields ?? []).flatMap((field) => ('name' in field ? [field.name] : []))
let payload: Payload

beforeAll(async () => {
	payload = await getPayload({
		config: await testHostConfig({
			catalog,
			db: sqliteAdapter({ client: { url: ':memory:' } }),
			access,
			accountIds: 'text',
			seedPacks: [{ key: 'starter', label: 'Starter', credits: 10, price: 100 }],
			admin: { group: 'Finance' },
			endpoints: { basePath: '/wallet' },
			collections: {
				ledger: {
					slug: 'wallet-ledger',
					overrides: (defaults) => ({
						...defaults,
						admin: { ...defaults.admin, group: 'Money' },
						fields: [...defaults.fields, { name: 'memo', type: 'text' }],
					}),
				},
			},
		}),
	})
})

afterAll(async () => {
	await payload.destroy()
})

async function call(path: string, headers: Record<string, string>, body?: unknown) {
	const request = new Request(`https://localhost/api${path}`, {
		headers: { host: 'localhost', 'content-type': 'application/json', ...headers },
		method: body === undefined ? 'GET' : 'POST',
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	const response = await handleEndpoints({ config: payload.config, request })
	return { status: response.status, body: z.unknown().parse(await response.json()) }
}

/** @description A user's personal account id, read through the renamed endpoints. */
async function personalAccount(headers: Record<string, string>): Promise<string> {
	const read = await call('/wallet/accounts', headers)
	const [account] = accountsBody.parse(read.body).accounts
	return z.string().parse(account?.id)
}

describe('a host configuring billing', () => {
	it('should keep the ledger under the host’s slug and serve billing under its base path', async () => {
		// Given: a user, and the service account the product debits through
		const user = await testUser(payload, 'Ada')
		const service = await testUser(payload, 'Renderer', 'service')
		const account = await personalAccount(user.headers)
		// When: the service debits a render at the renamed endpoint
		const debit = await call('/wallet/debit', service.headers, {
			userId: user.id,
			key: 'render-1',
			meter: 'render',
			quantity: 1,
		})
		// Then: the row lands in `wallet-ledger` against the account's text id, and the default
		// Slug does not exist
		const rows = await payload.find({
			collection: 'wallet-ledger',
			depth: 0,
			overrideAccess: true,
			where: { key: { equals: 'render-1' } },
		})
		expect(debit.status).toBe(200)
		expect(rows.docs.map((row) => ledgerRow.parse(row).account)).toStrictEqual([account])
		expect(Object.keys(payload.collections)).not.toContain('billing-ledger')
	})

	it('should apply the host’s override and admin group', () => {
		// Given: the booted host
		// When: its billing collections are inspected
		const ledger = payload.collections['wallet-ledger']?.config
		const payments = payload.collections['billing-payments']?.config
		// Then: the ledger has the extra field and its own group; the others use the host's group
		expect(fieldNames(ledger)).toContain('memo')
		expect([ledger?.admin.group, payments?.admin.group]).toStrictEqual(['Money', 'Finance'])
	})

	it('should let a payments rule admit a role that cannot read billing records', async () => {
		// Given: a buyer and a finance member
		const buyer = await testUser(payload, 'Grace')
		const finance = await testUser(payload, 'Margaret', 'finance')
		const account = await personalAccount(buyer.headers)
		// When: finance records a bank transfer and reads the ledger
		const recorded = await call('/wallet/payments', finance.headers, {
			accountId: account,
			pack: 'starter',
			key: 'transfer-finance',
		})
		const ledger = await call('/wallet-ledger', finance.headers)
		// Then: the payment is recorded and the ledger read is refused
		expect([recorded.status, ledger.status]).toStrictEqual([200, 403])
	})
})
