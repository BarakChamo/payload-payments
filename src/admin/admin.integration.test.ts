/**
 * @description The account billing overview against a real in-memory Payload: what staff see of an
 * account (balances, held reservations, ledger and payments) and the refusal anyone else gets, as
 * Payload's admin renders the tab.
 */

import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { accountOverview } from '../plugin/account-overview.js'
import { bootCredits, catalog } from '../plugin/credits-test-support.js'
import type { CreditsHarness } from '../plugin/credits-test-support.js'
import { paymentOperations } from '../plugin/payments.js'
import { AccountBillingView } from './index.js'

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits(undefined, {
		host: {
			// Payload's admin renders the tab with the request it authenticated; this route does the same.
			endpoints: [
				{
					method: 'get',
					path: '/overview/:id',
					handler: async (req) => {
						const view = await AccountBillingView({
							payload: req.payload,
							id: String(req.routeParams?.['id']),
							initPageResult: { req },
						})
						return Response.json({ html: renderToStaticMarkup(view) })
					},
				},
			],
		},
	})
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description A person with 120 coins, one spend and a held reservation of two renders. */
async function customer(name: string) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	await harness.spend(buyer.userId, 5, `${name}:episode`)
	const held = await harness.call('/billing/debit', {
		headers: harness.service.headers,
		body: {
			userId: buyer.userId,
			key: `${name}:render`,
			meter: 'render',
			quantity: 2,
			reserve: true,
		},
	})
	return { ...buyer, reservation: z.string().parse(held.body['reservation']) }
}

/** @description The tab as Payload renders it for a caller with `headers`. */
async function rendered(account: string, headers: Record<string, string>) {
	const response = await harness.call(`/overview/${account}`, { headers })
	return z.string().parse(response.body['html'])
}

describe('accountOverview', () => {
	it('should gather the account’s balances, reservations, ledger and payments', async () => {
		// Given: a customer who bought a pack, spent five coins and holds two renders
		const buyer = await customer('ada')
		// When: staff read the overview
		const overview = await accountOverview(harness.payload, catalog, buyer.account)
		// Then: it has the held render, the three rows newest first, and the payment
		expect(overview).toMatchObject({
			plan: 'free',
			heldCredits: 2,
			purchased: 113,
			reservations: [{ id: buyer.reservation, quantity: 2, meter: 'render', onFailure: 'release' }],
			ledger: [{ kind: 'usage' }, { kind: 'spend' }, { kind: 'purchase' }],
			payments: [{ pack: 'coins', status: 'confirmed' }],
		})
	})

	it('should answer nothing for an account that does not exist', async () => {
		// Given / When / Then: no such account
		await expect(accountOverview(harness.payload, catalog, '999999')).resolves.toBeUndefined()
	})
})

describe('AccountBillingView', () => {
	it('should show staff the overview with a release button and links', async () => {
		// Given: a customer with a held reservation
		const buyer = await customer('bea')
		// When: staff open the account's billing tab
		const html = await rendered(buyer.account, harness.staff.headers)
		// Then: it lists the reservation with its release route, and links to the full ledger
		expect(html).toContain(buyer.reservation)
		expect(html).toContain('Release')
		expect(html).toContain(
			`/admin/collections/billing-ledger?where[account][equals]=${buyer.account}`,
		)
	})

	it('should show a held payment’s review with a release action', async () => {
		// Given: a pack paid through the wallet and held after a fraud warning
		const buyer = await harness.person('dee')
		const reference = await harness.walletPack(buyer)
		await paymentOperations(catalog).review(harness.payload, {
			reference,
			warningRef: 'w-admin',
			mode: 'hold',
		})
		// When: staff open the account's billing tab
		const html = await rendered(buyer.account, harness.staff.headers)
		// Then: the payment shows as held, with a release button (no reservation is held)
		expect(html).toContain('<td>held</td>')
		expect(html).toContain('Nothing held.')
		expect(html).toContain('Release')
	})

	it('should refuse a member who is not staff', async () => {
		// Given: a customer
		const buyer = await customer('cy')
		// When: they open their own account's billing tab in the admin
		const html = await rendered(buyer.account, buyer.headers)
		// Then: they are refused
		expect(html).toContain('You cannot view billing for this account.')
		expect(html).not.toContain(buyer.reservation)
	})
})
