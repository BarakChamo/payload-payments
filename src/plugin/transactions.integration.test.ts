/**
 * @description Proves on the transactional databases (`TEST_DB=postgres` or `mongodb`; skipped on
 * SQLite) that an offer purchase writes its credit debit and its access grant in one transaction,
 * that concurrent spends serialize on the account's sequence without overspending, and that a
 * billing write inside a host's transaction which loses a race fails that transaction rather than
 * committing on its own. The file boots one database:
 * `getPayload` caches its instance, so a second boot in the same file would reuse a destroyed one.
 */

import { initTransaction, killTransaction } from 'payload'
import type { Payload, PayloadRequest } from 'payload'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { defineBilling } from '../index.js'
import { membershipsOf } from './accounts.js'
import { balanceOf } from './balance.js'
import {
	closeTestPayload,
	hostRequest,
	raceWrite,
	reservationOfDebit,
	testPayload,
} from './credits-test-support.js'
import { ledgerEntry } from './entries.js'
import { debit } from './ledger.js'
import { purchaseOffer } from './offers.js'
import { createAccountAccess } from './product-access.js'
import { issueCredits } from './purchases.js'
import { captureReservation, outcomeKey } from './reservations.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { testDB } from './test-db.js'

const catalog = defineBilling({
	accounts: ['personal'],
	id: 'pg',
	currency: 'usd',
	integerCredits: true,
	offers: { day: { label: 'Day pass', plan: 'vip', durationDays: 1, credits: 50 } },
	features: { vip: 'Everything' },
	meters: { render: { label: 'Renders', unit: 'video', credits: 1 } },
	plans: {
		free: { label: 'Free', grants: { credits: 0 }, limits: {} },
		vip: { label: 'VIP', enrollment: 'invite', features: ['vip'], grants: {}, limits: {} },
	},
})

/**
 * @description How the database refuses the losing write: Postgres reports the unique position or
 * key as an invalid field, MongoDB a write conflict to retry. Payload 3 on MongoDB may instead end
 * the transaction with its known transaction-number error (TESTING.md); the write is refused either
 * way.
 */
const REFUSED =
	/following field is invalid|retry your operation|does not match any in-progress transactions/u

let payload: Payload
const transactional = testDB() !== 'sqlite'

beforeAll(async () => {
	if (transactional) {
		payload = await testPayload(catalog)
	}
}, 180_000)

afterEach(() => {
	vi.restoreAllMocks()
})

afterAll(async () => {
	if (transactional) {
		await closeTestPayload(payload)
	}
})

async function fundedAccount(name: string, credits: number) {
	const user = await payload.create({
		collection: 'users',
		data: { name, email: `${name}@example.com` },
		overrideAccess: true,
	})
	const [account] = await membershipsOf(payload, catalog, { id: String(user.id), name })
	if (account === undefined) {
		throw new Error('A new user has a personal account.')
	}
	await issueCredits(payload, catalog, {
		accountId: account.id,
		key: `fund:${name}`,
		grants: { credits },
		kind: 'adjustment',
		reason: 'adjustment',
	})
	return account
}

/** @description Makes access-grant writes fail until the returned spy is restored. */
function failGrantWrites() {
	const create = payload.create.bind(payload)
	return vi.spyOn(payload, 'create').mockImplementation(async (options) => {
		if (options.collection === 'billing-access-grants') {
			throw new Error('grant storage unavailable')
		}
		return create(options)
	})
}

/** @description Five concurrent 30-credit spends against one account. */
async function raceSpends(account: Awaited<ReturnType<typeof fundedAccount>>) {
	return Promise.all(
		[1, 2, 3, 4, 5].map(async (n) =>
			debit(payload, catalog, {
				account,
				key: `race:${String(n)}`,
				credits: 30,
				label: 'Item',
				overageBilling: false,
			}),
		),
	)
}

describe.skipIf(!transactional)('offers in a transaction', () => {
	// @lat: [[tests#Concurrency#Offer is all or nothing]]
	it('should leave neither the debit nor the grant when the grant write fails', async () => {
		// Given: an account with 120 credits and a grant write that fails
		const account = await fundedAccount('atomic', 120)
		const spy = failGrantWrites()
		// When: the offer is bought
		const attempt = purchaseOffer(payload, catalog, { account, offer: 'day', key: 'atomic' })
		// Then: it fails, the debit rolled back with the grant, and the credits are intact
		await expect(attempt).rejects.toThrow('grant storage unavailable')
		spy.mockRestore()
		const balance = await balanceOf(payload, catalog, account.id)
		expect([balance.purchased, balance.access.features['vip']]).toStrictEqual([120, false])
		// And: buying again succeeds once
		const bought = await purchaseOffer(payload, catalog, { account, offer: 'day', key: 'atomic' })
		expect(bought).toMatchObject({ ok: true, value: { replayed: false } })
		const after = await balanceOf(payload, catalog, account.id)
		expect(after.purchased).toBe(70)
	}, 60_000)
})

describe.skipIf(!transactional)('concurrent spends', () => {
	// @lat: [[tests#Concurrency#Concurrent spends serialize]]
	it('should serialize concurrent spends on the account sequence', async () => {
		// Given: an account with 100 credits
		const account = await fundedAccount('racer', 100)
		// When: five 30-credit spends race
		const results = await raceSpends(account)
		// Then: three succeed, two are refused for insufficient credits, and ten credits remain
		expect(results.filter((result) => result.ok)).toHaveLength(3)
		expect(results.filter((result) => !result.ok)).toHaveLength(2)
		const balance = await balanceOf(payload, catalog, account.id)
		expect(balance.purchased).toBe(10)
	}, 60_000)
})

/** @description A host request with its own open transaction, as a product hook would hold. */
async function hostTransaction(): Promise<PayloadRequest> {
	const req = hostRequest(payload)
	await initTransaction(req)
	expect(req.transactionID).toBeDefined()
	return req
}

/** @description The host's own write inside its transaction: a user standing in for its result. */
async function hostWrite(req: PayloadRequest, name: string) {
	const user = await payload.create({
		collection: 'users',
		data: { name, email: `${name}@example.com` },
		overrideAccess: true,
		req,
	})
	return String(user.id)
}

async function userExists(id: string) {
	const found = await payload.count({
		collection: 'users',
		overrideAccess: true,
		where: { id: { equals: id } },
	})
	return found.totalDocs === 1
}

describe.skipIf(!transactional)('billing writes inside a host transaction', () => {
	// @lat: [[tests#Concurrency#Capture inside a host transaction fails rather than commits alone]]
	it('should fail the capture, not commit it alone, when a concurrent spend takes its position', async () => {
		// Given: an account with a 10-render reservation, and a host transaction holding its result
		const account = await fundedAccount('capturer', 100)
		const reserved = await debit(payload, catalog, {
			account,
			key: 'render-1',
			meter: 'render',
			quantity: 10,
			reserve: true,
			overageBilling: false,
		})
		const reservation = reservationOfDebit(reserved)
		const req = await hostTransaction()
		const result = await hostWrite(req, 'capture-result')
		// And: a 5-credit spend that lands just before the capture's row
		raceWrite(
			payload,
			DEFAULT_SLUGS.ledger,
			(data) => data['key'] === outcomeKey(reservation),
			async () =>
				debit(payload, catalog, {
					account,
					key: 'competitor',
					credits: 5,
					label: 'Item',
					overageBilling: false,
				}),
		)
		// When: the host captures the reservation in its transaction
		const capture = captureReservation(req, 'render-1', reservation)
		// Then: the capture fails, and neither it nor the host's result was committed
		await expect(capture).rejects.toThrow(REFUSED)
		await killTransaction(req)
		await expect(ledgerEntry(payload, outcomeKey(reservation))).resolves.toBeUndefined()
		await expect(userExists(result)).resolves.toBe(false)
	}, 60_000)

	it('should fail a grant, not replay it, when a concurrent grant takes its key', async () => {
		// Given: a host transaction holding its result, and the same grant written concurrently
		const account = await fundedAccount('granted', 0)
		const access = createAccountAccess(catalog)
		const grant = {
			account: account.id,
			plan: 'vip' as const,
			key: 'promo:granted',
			reason: 'Promotion',
			expiresAt: new Date(Date.now() + 86_400_000),
		}
		const req = await hostTransaction()
		const result = await hostWrite(req, 'grant-result')
		raceWrite(
			payload,
			DEFAULT_SLUGS.accessGrants,
			(data) => data['key'] === grant.key,
			async () => access.grant(payload, grant),
		)
		// When: the host issues the grant in its transaction
		const issued = access.grant(payload, grant, req)
		// Then: the grant fails so the host's transaction owner retries, and the host write is gone
		await expect(issued).rejects.toThrow(REFUSED)
		await killTransaction(req)
		await expect(userExists(result)).resolves.toBe(false)
	}, 60_000)
})
