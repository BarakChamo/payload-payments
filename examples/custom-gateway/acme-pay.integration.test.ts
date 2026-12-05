/**
 * @description Acme Pay inside the billing plugin on the database `TEST_DB` selects. A checkout goes
 * through Acme, and Acme's signed notice to `/api/billing/providers/acme_pay/webhook` grants the
 * pack once billing's lookup finds it paid. A forged notice changes nothing, and a payment whose
 * notice was lost is confirmed by the next reconcile run.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { createBillingClient } from 'payload-payments/client'
import { DEFAULT_SLUGS } from 'payload-payments/plugin'
import { USER_HEADER } from 'payload-payments/plugin/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootExample, closeExample, deliverNotice, endpointFetch, ORIGIN } from '../test-support.js'
import { acmeNotice, fakeAcme } from './fake-acme.js'
import { catalog, acmeExampleConfig } from './src/config.js'

const SECRET_KEY = 'sk_acme_test'
const RECONCILE_SECRET = 'reconcile-secret'
const NOTICE_ROUTE = '/api/billing/providers/acme_pay/webhook'
const acme = fakeAcme()

let payload: Payload

beforeAll(async () => {
	payload = await bootExample(async (db) =>
		acmeExampleConfig({
			db,
			acme: { secretKey: SECRET_KEY, fetch: acme.respond },
			reconcileSecret: RECONCILE_SECRET,
		}),
	)
})

afterAll(async () => {
	await closeExample(payload)
})

/** @description A buyer signed in to the test host, their client, and a pending Acme checkout. */
async function pendingCheckout(name: string) {
	const user = await payload.create({
		collection: 'users',
		data: { name, role: 'user' },
		overrideAccess: true,
	})
	const fetcher = endpointFetch(payload, { [USER_HEADER]: String(user.id) })
	const client = createBillingClient(catalog, fetcher, { base: `${ORIGIN}/api/billing` })
	const purchased = async () => {
		const read = await client.getAccounts()
		invariant(read.ok, 'A signed-in buyer can read their accounts.')
		return read.value.accounts[0]
	}
	const account = await purchased()
	invariant(account !== undefined, 'A new buyer has a personal account.')
	const started = await client.buyPack(account.id, 'coins')
	invariant(started.ok, 'Acme sells the coins pack in naira.')
	// Acme's checkout page ends with `acme_<reference>`.
	const reference = z.string().parse(started.value.url.split('/acme_').at(-1))
	return {
		reference,
		purchased: async () => {
			const latest = await purchased()
			return latest?.purchased
		},
	}
}

describe('Acme Pay in billing', () => {
	it('should grant the pack when Acme’s signed notice arrives and the lookup finds it paid', async () => {
		// Given: a buyer at Acme's checkout
		const buyer = await pendingCheckout('Chinua')
		// When: they pay, and Acme notifies billing
		acme.paid(buyer.reference)
		const notice = acmeNotice('charge.success', buyer.reference, SECRET_KEY)
		const status = await deliverNotice(payload, NOTICE_ROUTE, notice)
		// Then: the notice is acknowledged and the coins are granted
		expect(status).toBe(200)
		await expect(buyer.purchased()).resolves.toBe(100)
	})

	it('should refuse a forged notice and grant nothing', async () => {
		// Given: a paid checkout
		const buyer = await pendingCheckout('Ngozi')
		acme.paid(buyer.reference)
		// When: a notice signed with the wrong key arrives
		const forged = acmeNotice('charge.success', buyer.reference, 'not-the-key')
		const status = await deliverNotice(payload, NOTICE_ROUTE, forged)
		// Then: billing refuses it, and nothing is granted
		expect(status).toBe(400)
		await expect(buyer.purchased()).resolves.toBe(0)
	})

	it('should confirm a paid checkout whose notice never came on the next reconcile run', async () => {
		// Given: a checkout paid five minutes ago whose notice was lost
		const buyer = await pendingCheckout('Ama')
		acme.paid(buyer.reference)
		await payload.update({
			collection: DEFAULT_SLUGS.payments,
			overrideAccess: true,
			where: { reference: { equals: buyer.reference } },
			data: { createdAt: new Date(Date.now() - 5 * 60_000).toISOString() },
		})
		// When: the scheduler runs reconcile
		const scheduler = endpointFetch(payload, { authorization: `Bearer ${RECONCILE_SECRET}` })
		const run = await scheduler(`${ORIGIN}/api/billing/payments/reconcile`)
		// Then: the run confirmed it by asking Acme, and the coins are granted
		expect(run.status).toBe(200)
		await expect(run.json()).resolves.toMatchObject({ confirmed: 1 })
		await expect(buyer.purchased()).resolves.toBe(100)
	})
})
