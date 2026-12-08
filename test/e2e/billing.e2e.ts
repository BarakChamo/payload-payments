/**
 * @description End to end through the dev app: Payload's admin lists billing's collections and
 * seeded packs; a customer signed in with a real session buys a pack through billing's HTTP API,
 * the `dev_pay` gateway's signed notice confirms it through a lookup, and staff see the paid
 * payment and its ledger rows in the admin, and add a credit adjustment through the admin's own
 * form. Forged notices and an unauthenticated reconcile are refused.
 */

import { expect, request as http, test } from '@playwright/test'
import type { APIRequestContext, Page } from '@playwright/test'
import { z } from 'zod'

import { devCustomer } from '../../dev/helpers/credentials.js'

const CRON_SECRET = process.env['CRON_SECRET'] ?? 'dev-cron-secret'

const accountSchema = z.object({
	id: z.string(),
	name: z.string(),
	purchased: z.number(),
	spendableCredits: z.number(),
})
type Account = z.infer<typeof accountSchema>

const baseURL = (): string => {
	const url = process.env['E2E_BASE_URL']
	if (url === undefined) {
		throw new Error('playwright.config.ts sets E2E_BASE_URL.')
	}
	return url
}

/** @description A request context signed in as the demo customer with a Payload session cookie. */
async function customer(): Promise<APIRequestContext> {
	const context = await http.newContext({
		baseURL: baseURL(),
		extraHTTPHeaders: { origin: baseURL() },
	})
	const login = await context.post('/api/users/login', {
		data: { email: devCustomer.email, password: devCustomer.password },
	})
	expect(login.status()).toBe(200)
	return context
}

async function personalAccount(context: APIRequestContext): Promise<Account> {
	const response = await context.get('/api/billing/accounts')
	expect(response.status()).toBe(200)
	const { accounts } = z
		.object({ accounts: z.tuple([accountSchema], accountSchema) })
		.parse(await response.json())
	return accounts[0]
}

async function signInAsStaff(page: Page) {
	await page.goto('/admin')
	await expect(page).not.toHaveURL(/login/u, { timeout: 60_000 })
}

// @lat: [[tests#End to end#Admin lists collections and seeded packs]]
test('the admin lists billing’s collections and the seeded credit packs', async ({ page }) => {
	await signInAsStaff(page)
	await page.goto('/admin/collections/billing-credit-packs')
	const rows = page.locator('table tbody tr')
	await expect(rows).toHaveCount(2, { timeout: 60_000 })
	await expect(page.locator('table')).toContainText('100 credits')
	await expect(page.locator('table')).toContainText('1,000 credits')
	for (const slug of ['billing-ledger', 'billing-payments', 'billing-balances']) {
		const list = await page.goto(`/admin/collections/${slug}`)
		expect(list?.status()).toBe(200)
	}
})

// @lat: [[tests#End to end#Purchase confirmed by the gateway notice]]
test('a customer buys a pack and the gateway’s notice confirms it', async ({ page }) => {
	const context = await customer()
	const before = await personalAccount(context)

	// The customer starts a checkout; the gateway answers with where to pay.
	const started = await context.post('/api/billing/credit-packs/checkout', {
		data: { accountId: before.id, pack: 'starter' },
	})
	expect(started.status()).toBe(200)
	const { url } = z.object({ url: z.string() }).parse(await started.json())
	const reference = url.split('/').at(-1) ?? ''
	expect(reference).toMatch(/^[0-9a-f]{32}$/u)

	// The customer pays; the gateway posts its signed notice and billing looks the payment up.
	const paid = await context.post(`/api/dev/pay/${reference}`)
	expect(await paid.json()).toEqual({ paid: true, notified: true })

	const after = await personalAccount(context)
	// The starter pack issues 100 paid credits and a 10-credit bonus.
	expect(after.purchased).toBe(before.purchased + 110)
	expect(after.spendableCredits).toBe(before.spendableCredits + 110)

	// Staff see the payment confirmed in the admin.
	await signInAsStaff(page)
	await page.goto(`/admin/collections/billing-payments?where[reference][equals]=${reference}`)
	await expect(page.locator('table tbody tr')).toHaveCount(1, { timeout: 60_000 })
	await expect(page.locator('table tbody tr')).toContainText('confirmed')
	await context.dispose()
})

// @lat: [[tests#End to end#Staff adjustment through the admin form]]
test('staff add a credit adjustment through the admin form', async ({ page }) => {
	const context = await customer()
	const before = await personalAccount(context)

	// Staff fill in only the account and the credits; billing completes the rest of the row.
	await signInAsStaff(page)
	await page.goto('/admin/collections/billing-ledger/create')
	// A click before the admin hydrates, or before its first options request compiles, opens no
	// menu, so the picker is opened again until the account is offered.
	const option = page.locator('.rs__option', { hasText: before.name }).first()
	await expect(async () => {
		await page.locator('#field-account').click()
		await expect(option).toBeVisible({ timeout: 5000 })
	}).toPass({ timeout: 60_000 })
	await option.click()
	await page.locator('#field-credits').fill('7')
	await page.locator('#action-save').click()
	await expect(page).toHaveURL(/billing-ledger\/(?!create)[^/]+$/u, { timeout: 60_000 })

	const after = await personalAccount(context)
	expect(after.purchased).toBe(before.purchased + 7)
	await context.dispose()
})

// @lat: [[tests#End to end#Customer cannot read the ledger]]
test('a customer cannot read the ledger collection', async () => {
	const context = await customer()
	const response = await context.get('/api/billing-ledger')
	expect(response.status()).toBe(403)
	await context.dispose()
})

// @lat: [[tests#End to end#Forged notice refused end to end]]
test('a forged notice is refused and grants nothing', async () => {
	const context = await http.newContext({ baseURL: baseURL() })
	const response = await context.post('/api/billing/providers/dev_pay/webhook', {
		headers: { 'content-type': 'application/json', 'x-test-signature': 'forged' },
		data: { type: 'payment', reference: '0'.repeat(32) },
	})
	expect(response.status()).toBe(400)
	await context.dispose()
})

// @lat: [[tests#End to end#Reconcile needs the scheduler's secret]]
test('reconcile answers only to the scheduler’s secret', async () => {
	const context = await http.newContext({ baseURL: baseURL() })
	const refused = await context.get('/api/billing/payments/reconcile')
	expect(refused.status()).toBe(401)
	const run = await context.get('/api/billing/payments/reconcile', {
		headers: { authorization: `Bearer ${CRON_SECRET}` },
	})
	expect(run.status()).toBe(200)
	expect(await run.json()).toMatchObject({ checked: expect.any(Number), errors: 0 })
	await context.dispose()
})

// @lat: [[tests#End to end#Staff see the account billing tab]]
test('staff see an account’s billing tab', async ({ page }) => {
	const context = await customer()
	const account = await personalAccount(context)
	await signInAsStaff(page)
	const response = await page.goto(`/admin/collections/accounts/${account.id}/billing`)
	expect(response?.status()).toBe(200)
	await expect(page.getByRole('heading', { name: 'Balances' })).toBeVisible({ timeout: 60_000 })
	await expect(page.getByRole('heading', { name: 'Held reservations' })).toBeVisible()
	await expect(page.getByRole('link', { name: 'Full ledger' })).toBeVisible()
})
