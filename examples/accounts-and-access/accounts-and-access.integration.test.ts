/**
 * @description The accounts-and-access example on the database `TEST_DB` selects. Billing's
 * collections are installed under the host's slugs with its override applied, and the routes under
 * its base path. An organization's members see it and outsiders do not. Support may read the ledger
 * but not change it, and finance may adjust an organization's credits.
 */

import { invariant } from '@tenets/invariant'
import type { Field, Payload } from 'payload'
import { createBillingClient } from 'payload-payments/client'
import { testGateway } from 'payload-payments/gateway/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { payload3OnMongo } from '../../src/plugin/test-db.js'
import { bootExample, closeExample, endpointFetch, ORIGIN } from '../test-support.js'
import { catalog, SLUGS, teamsExampleConfig } from './src/config.js'

const PASSWORD = 'correct horse battery staple'

let payload: Payload
let organization: { id: number | string }

beforeAll(async () => {
	payload = await bootExample(async (db) =>
		teamsExampleConfig(db, [testGateway({ currencies: ['usd'] }).gateway]),
	)
	organization = await payload.create({
		collection: 'organizations',
		data: { name: 'Acme Studio' },
		overrideAccess: true,
	})
})

afterAll(async () => {
	await closeExample(payload)
})

/** @description A user with a staff role, optionally in the organization, signed in. */
async function person(email: string, staffRole: string, membership?: 'owner' | 'member') {
	const user = await payload.create({
		collection: 'users',
		data: { email, password: PASSWORD, staffRole },
		overrideAccess: true,
	})
	if (membership !== undefined) {
		await payload.create({
			collection: 'organization-members',
			data: { organization: organization.id, userId: String(user.id), role: membership },
			overrideAccess: true,
		})
	}
	const { token } = await payload.login({
		collection: 'users',
		data: { email, password: PASSWORD },
	})
	invariant(token !== undefined, 'Payload returns a token on login.')
	const fetcher = endpointFetch(payload, { authorization: `JWT ${token}` })
	return {
		// The Local API takes the signed-in user with the collection it signs in to.
		user: { ...user, collection: 'users' },
		fetch: fetcher,
		// The host serves billing under `/api/money`, so the client is told where.
		client: createBillingClient(catalog, fetcher, { base: `${ORIGIN}/api/money` }),
	}
}

/** @description The names of a collection's named fields. */
const fieldNamesOf = (fields: readonly Field[]) =>
	fields.flatMap((field) => ('name' in field ? [field.name] : []))

describe('collections the host configures', () => {
	it('should install billing under the host’s slugs, with its override applied', () => {
		// Given: the booted example
		const missing = Object.values(SLUGS).filter((slug) => !(slug in payload.collections))
		const payments = Object.values(payload.collections)
			.map((collection) => collection.config)
			.filter((config) => config.slug === SLUGS.payments)
		// Then: billing's collections use the host's slugs, and payments carry the host's field
		expect(missing).toStrictEqual([])
		expect(Object.keys(payload.collections)).not.toContain('billing-ledger')
		expect(payments.map((config) => config.admin.group)).toStrictEqual(['Finance'])
		expect(payments.flatMap((config) => fieldNamesOf(config.fields))).toContain('internalNote')
	})
})

describe('who sees an organization’s billing', () => {
	it('should show the organization to its members and not to anyone else', async () => {
		// Given: an owner of the organization and a customer outside it
		const owner = await person('owner@example.com', 'none', 'owner')
		const outsider = await person('outsider@example.com', 'none')
		// When: each reads their billing accounts, and the outsider tries to buy for it
		const mine = await owner.client.getAccounts()
		const theirs = await outsider.client.getAccounts()
		const bought = await outsider.client.buyPack(String(organization.id), 'team')
		// Then: the owner sees it, the outsider sees nothing and cannot buy for it
		expect(mine).toMatchObject({ ok: true, value: { accounts: [{ name: 'Acme Studio' }] } })
		expect(theirs).toMatchObject({ ok: true, value: { accounts: [] } })
		expect(bought).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } })
	})

	it('should let support read the ledger and refuse it to a customer', async () => {
		// Given: a support agent and a member of the organization
		const support = await person('support@example.com', 'support')
		const member = await person('member@example.com', 'none', 'member')
		// When: each reads the ledger through Payload's REST API
		const asSupport = await support.fetch(`${ORIGIN}/api/${SLUGS.ledger}`)
		const asMember = await member.fetch(`${ORIGIN}/api/${SLUGS.ledger}`)
		// Then: support may read it, and the member may not
		expect([asSupport.status, asMember.status]).toStrictEqual([200, 403])
	})
})

describe('who changes an organization’s credits', () => {
	// Payload 3 on MongoDB: a known adapter issue with this sequence; see TESTING.md.
	it.skipIf(payload3OnMongo())(
		'should let finance adjust credits and refuse the same adjustment from support',
		async () => {
			// Given: finance, support, and an owner watching the organization's balance
			const finance = await person('finance@example.com', 'finance')
			const support = await person('support-2@example.com', 'support')
			const owner = await person('owner-2@example.com', 'none', 'owner')
			const adjustment = { account: organization.id, credits: 25, reason: 'goodwill' }
			// When: support, then finance, add 25 goodwill credits
			const bySupport = payload.create({
				collection: SLUGS.ledger,
				data: adjustment,
				overrideAccess: false,
				user: support.user,
			})
			await expect(bySupport).rejects.toThrow(/not allowed/u)
			await payload.create({
				collection: SLUGS.ledger,
				data: adjustment,
				overrideAccess: false,
				user: finance.user,
			})
			// Then: the organization holds the 25 credits finance added, once
			const read = await owner.client.getAccounts()
			expect(read).toMatchObject({ ok: true, value: { accounts: [{ spendableCredits: 25 }] } })
		},
	)
})
