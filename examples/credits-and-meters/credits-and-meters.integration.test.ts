/**
 * @description The credits example end to end on the database `TEST_DB` selects. A signed-in user
 * buys a pack through a test gateway; the gateway's signed notice settles it. The service account
 * then debits meters: reserved and released, charged once per key, and refused past the balance.
 * Every call goes through `createBillingClient` and billing's HTTP routes.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { createBillingClient } from 'payload-payments/client'
import { testGateway } from 'payload-payments/gateway/testing'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootExample, closeExample, deliverNotice, endpointFetch, ORIGIN } from '../test-support.js'
import { catalog } from './src/catalog.js'
import { creditsExampleConfig } from './src/config.js'

const PASSWORD = 'correct horse battery staple'
const demoPay = testGateway({ provider: 'demo_pay', currencies: ['usd'] })

let payload: Payload

beforeAll(async () => {
	payload = await bootExample(async (db) =>
		creditsExampleConfig({ db, payments: [demoPay.gateway] }),
	)
})

afterAll(async () => {
	await closeExample(payload)
})

/** @description A user with a role, signed in; returns their id and a billing client for them. */
async function signedIn(email: string, role: 'user' | 'service' = 'user') {
	const user = await payload.create({
		collection: 'users',
		data: { email, password: PASSWORD, role },
		overrideAccess: true,
	})
	const { token } = await payload.login({
		collection: 'users',
		data: { email, password: PASSWORD },
	})
	invariant(token !== undefined, 'Payload returns a token on login.')
	const fetcher = endpointFetch(payload, { authorization: `JWT ${token}` })
	return {
		id: String(user.id),
		client: createBillingClient(catalog, fetcher, { base: `${ORIGIN}/api/billing` }),
	}
}

/** @description The caller's one personal account, as billing reports it. */
async function accountOf(client: Awaited<ReturnType<typeof signedIn>>['client']) {
	const read = await client.getAccounts()
	invariant(read.ok, 'A signed-in user can read their accounts.')
	const [account] = read.value.accounts
	invariant(account !== undefined, 'A new user has a personal account.')
	return account
}

describe('buying credits', () => {
	it('should grant a pack’s credits once its gateway confirms the payment', async () => {
		// Given: a signed-in user with their personal account
		const buyer = await signedIn('buyer@example.com')
		const account = await accountOf(buyer.client)
		// When: they buy the starter pack and Demo Pay reports it paid
		const started = await buyer.client.buyPack(account.id, 'starter')
		invariant(started.ok, 'The starter pack is on sale in USD.')
		const reference = z.string().parse(started.value.url.split('/').at(-1))
		demoPay.pay(reference)
		const notice = demoPay.notice({ type: 'payment', reference })
		const status = await deliverNotice(payload, '/api/billing/providers/demo_pay/webhook', notice)
		// Then: the notice is acknowledged and the 100 credits are theirs
		expect(status).toBe(200)
		await expect(accountOf(buyer.client)).resolves.toMatchObject({ purchased: 100 })
	})
})

describe('spending credits on meters', () => {
	it('should hold credits for a reservation and give them back on release', async () => {
		// Given: a user with credits, and the service that runs their exports
		const user = await signedIn('exporter@example.com')
		const account = await accountOf(user.client)
		const service = await signedIn('worker@example.com', 'service')
		// When: the service reserves two exports, then the work fails and it releases them
		const reserved = await service.client.debit({
			userId: user.id,
			accountId: account.id,
			key: 'export-job-1',
			meter: 'export',
			quantity: 2,
			reserve: true,
		})
		invariant(reserved.ok, 'The export is reserved.')
		const { reservation } = reserved.value
		invariant(reservation !== undefined, 'A reserved export names its reservation.')
		const held = await accountOf(user.client)
		const released = await service.client.release(reservation)
		// Then: the ten credits were held, and are back once released
		expect(held.heldCredits).toBe(10)
		expect(released).toStrictEqual({ ok: true, value: { released: true } })
		await expect(accountOf(user.client)).resolves.toMatchObject({ heldCredits: 0 })
		// And: the user's app can see the reservation was released, as it polls after a failure
		await expect(user.client.reservation(reservation)).resolves.toMatchObject({
			ok: true,
			value: { status: 'released', released: true },
		})
	})

	it('should charge a debit once per key, and refuse one the balance cannot cover', async () => {
		// Given: a user on the free plan's ten credits, and the service
		const user = await signedIn('caller@example.com')
		const account = await accountOf(user.client)
		const service = await signedIn('api@example.com', 'service')
		const calls = { userId: user.id, accountId: account.id, meter: 'api_call' } as const
		// When: three calls are charged, the same request is retried, and then 50 more are tried
		const first = await service.client.debit({ ...calls, key: 'calls-1', quantity: 3 })
		const retried = await service.client.debit({ ...calls, key: 'calls-1', quantity: 3 })
		const tooMany = await service.client.debit({ ...calls, key: 'calls-2', quantity: 50 })
		// Then: three credits were spent once, and the large debit was refused for credits
		expect(first).toMatchObject({ ok: true, value: { replayed: false } })
		expect(retried).toMatchObject({ ok: true, value: { replayed: true } })
		expect(tooMany).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_CREDITS' } })
		await expect(accountOf(user.client)).resolves.toMatchObject({ spendableCredits: 7 })
	})

	it('should refuse a debit from a caller who is not the service', async () => {
		// Given: a signed-in user who is not the service account
		const user = await signedIn('sneaky@example.com')
		const account = await accountOf(user.client)
		// When: they try to debit their own account
		const debited = await user.client.debit({
			userId: user.id,
			accountId: account.id,
			key: 'self-debit',
			meter: 'api_call',
			quantity: 1,
		})
		// Then: billing refuses it
		expect(debited.ok).toBe(false)
	})
})
