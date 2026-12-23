/**
 * @description The account billing overview against a real in-memory Payload: what staff see of an
 * account (balances, held reservations, ledger and payments) and the refusal anyone else gets, as
 * Payload's admin renders the tab.
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { accountOverview } from '../plugin/account-overview.js'
import { bootCredits, catalog } from '../plugin/credits-test-support.js'
import type { CreditsHarness } from '../plugin/credits-test-support.js'
import { paymentOperations } from '../plugin/payments.js'
import { AccountBillingView } from './index.js'

// The button posts from the browser, so static markup would not show where to.
vi.mock('./release-button.js', () => ({
	ReleaseButton: ({ url }: { readonly url: string }) =>
		createElement('button', { 'data-url': url }, 'Release'),
}))

let harness: CreditsHarness
/** @description Where the host mounts Payload: its routes and the Next.js base path. */
let mount: { readonly admin: string; readonly api: string; readonly base: string }

beforeAll(async () => {
	harness = await bootCredits(undefined, {
		host: {
			// Payload's admin renders the tab with the request it authenticated; this route does the same.
			endpoints: [
				{
					method: 'get',
					path: '/overview/:id',
					handler: async (req) => {
						const { admin, api, base } = mount
						vi.stubEnv('NEXT_BASE_PATH', base)
						Object.assign(req.payload.config.routes, { admin, api })
						const view = await AccountBillingView({
							payload: req.payload,
							id: String(req.routeParams?.['id']),
							initPageResult: { req },
						})
						const html = renderToStaticMarkup(view)
						vi.unstubAllEnvs()
						Object.assign(req.payload.config.routes, { admin: '/admin', api: '/api' })
						return Response.json({ html })
					},
				},
			],
		},
	})
})

beforeEach(() => {
	mount = { admin: '/admin', api: '/api', base: '' }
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

/** @description Each value of an attribute in the markup, in order. */
const valuesOf = (html: string, attribute: string) =>
	html
		.split(` ${attribute}="`)
		.slice(1)
		.map((rest) => rest.slice(0, rest.indexOf('"')))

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

	// @lat: [[tests#Host paths#Billing tab addresses follow the host]]
	it.each([
		{ admin: '/admin', api: '/api', base: '', links: '/admin', posts: '/api' },
		{ admin: '/', api: '/api', base: '/admin', links: '/admin', posts: '/admin/api' },
		{ admin: '/admin', api: '/rest', base: '/cms', links: '/cms/admin', posts: '/cms/rest' },
	])(
		'should link and release under $links and $posts for admin $admin, API $api and base "$base"',
		async ({ links, posts, ...host }) => {
			// Given: a customer with a held reservation and a held payment, on a host mounted there
			const buyer = await customer(`mounted${host.base}${host.api}`)
			const reference = await harness.walletPack(buyer)
			await paymentOperations(catalog).review(harness.payload, {
				reference,
				warningRef: `w-${reference}`,
				mode: 'hold',
			})
			mount = host
			// When: staff open the account's billing tab
			const html = await rendered(buyer.account, harness.staff.headers)
			// Then: every link opens the admin there, and both releases post to billing's API there
			const hrefs = valuesOf(html, 'href')
			expect(hrefs.length).toBeGreaterThan(0)
			expect(
				hrefs.filter((href) => !href.startsWith(`${links}/collections/billing-`)),
			).toStrictEqual([])
			const urls = valuesOf(html, 'data-url')
			expect(urls).toStrictEqual([
				`${posts}/billing/reservations/${encodeURIComponent(buyer.reservation)}/release`,
				`${posts}/billing/payments/${reference}/release-review`,
			])
		},
	)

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
