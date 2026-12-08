/**
 * @description Early fraud warnings against a real in-memory Payload: a warning flags the payment
 * it names, or holds it so its credits cannot be spent until staff release it, once per warning (a
 * replay never reopens a released payment); a held payment can be refunded without releasing it
 * first; a warning about an unknown payment, or with `log`, changes nothing; and only staff
 * release.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { bootCredits, catalog } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { applyNotice } from './gateways.js'
import { paymentByReference, paymentOperations } from './payments.js'

let harness: CreditsHarness

beforeAll(async () => {
	// The route runs with `hold`; `flag` and `log` are applied through the same operation directly.
	harness = await bootCredits(undefined, { fraudWarnings: 'hold' })
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description The wallet reports an early fraud warning on a payment it took, in a signed notice. */
async function warn(reference: string, warningRef: string) {
	return harness.notify(
		harness.wallet.notice({ type: 'fraudWarning', providerRef: `pi_${reference}`, warningRef }),
	)
}

/** @description Applies a warning as the notice route does, under another mode. */
async function applyWarning(reference: string, warningRef: string, mode: 'log' | 'flag' | 'hold') {
	const read = await harness.wallet.gateway.readNotice(
		harness.wallet.notice({ type: 'fraudWarning', providerRef: `pi_${reference}`, warningRef }),
	)
	if (!read.ok || read.value.kind === 'unrelated') {
		throw new Error('The test gateway reads a fraud warning.')
	}
	return applyNotice(harness.payload, catalog, harness.wallet.gateway, read.value, mode)
}

const release = async (reference: string, headers: Record<string, string>) =>
	harness.call(`/billing/payments/${reference}/release-review`, { headers, body: {} })

const reviewOf = async (reference: string) => {
	const payment = await paymentByReference(harness.payload, reference)
	return payment?.review
}

/** @description The kinds of the account's ledger rows, oldest first. */
const kindsOf = async (account: string) => {
	const rows = await harness.rowsOf(account)
	return rows.map((row) => row.kind)
}

describe('early fraud warnings', () => {
	it('should flag the payment and leave its credits spendable', async () => {
		// Given: a pack paid through the wallet
		const buyer = await harness.person('flagged')
		const reference = await harness.walletPack(buyer)
		// When: a warning arrives under `flag`
		const applied = await applyWarning(reference, 'w-flag', 'flag')
		// Then: the payment is marked for review and nothing is frozen
		expect(applied).toStrictEqual({ ok: true, value: 'reviewed' })
		await expect(reviewOf(reference)).resolves.toBe('flagged')
		const spent = await harness.spend(buyer.userId, 1, 'flagged-spend')
		expect(spent.status).toBe(200)
		await expect(kindsOf(buyer.account)).resolves.toStrictEqual(['purchase', 'spend'])
	})

	// @lat: [[tests#Fraud reviews#Held pack frozen until release]]
	it('should freeze a held pack until staff release it', async () => {
		// Given: a pack of 120 coins paid through the wallet
		const buyer = await harness.person('held')
		const reference = await harness.walletPack(buyer)
		// When: a warning arrives under `hold`
		const status = await warn(reference, 'w-hold')
		const frozen = await harness.spend(buyer.userId, 1, 'held-spend')
		// Then: the payment is held and a debit is refused
		expect(status).toBe(200)
		await expect(reviewOf(reference)).resolves.toBe('held')
		expect([frozen.status, frozen.body['error']]).toStrictEqual([
			402,
			expect.objectContaining({ code: 'INSUFFICIENT_CREDITS' }),
		])
		// When: staff release it
		const released = await release(reference, harness.staff.headers)
		// Then: the credits are spendable again and the summary says released
		expect([released.status, released.body['review']]).toStrictEqual([200, 'released'])
		const account = await buyer.current()
		const spent = await harness.spend(buyer.userId, 1, 'released-spend')
		expect([account.purchased, spent.status]).toStrictEqual([120, 200])
	})

	// @lat: [[tests#Fraud reviews#Warning applied once and never reopened]]
	it('should apply a replayed warning once and never reopen a released payment', async () => {
		// Given: a held pack that staff released
		const buyer = await harness.person('replayed')
		const reference = await harness.walletPack(buyer)
		await warn(reference, 'w-replay')
		await warn(reference, 'w-replay')
		const kinds = await kindsOf(buyer.account)
		const held = kinds.filter((kind) => kind === 'review')
		await release(reference, harness.staff.headers)
		// When: the same warning, and a new one, arrive again
		await warn(reference, 'w-replay')
		await warn(reference, 'w-again')
		// Then: one hold row was written, and the payment stays released with spendable credits
		expect(held).toHaveLength(1)
		await expect(reviewOf(reference)).resolves.toBe('released')
		const account = await buyer.current()
		expect(account.purchased).toBe(120)
	})

	// @lat: [[tests#Fraud reviews#Refund reverses a held payment directly]]
	it('should reverse a held payment on a refund without releasing it first', async () => {
		// Given: a held pack
		const buyer = await harness.person('refunded')
		const reference = await harness.walletPack(buyer)
		await warn(reference, 'w-refund')
		// When: it is refunded in full
		const reversed = await paymentOperations(catalog).reverse(harness.payload, {
			reference,
			amount: 499,
			cause: 'refund',
			eventId: 're-held',
		})
		// Then: its frozen credits are reversed
		expect(reversed).toStrictEqual({ ok: true, value: 'reversed' })
		await expect(paymentByReference(harness.payload, reference)).resolves.toMatchObject({
			refunded: 499,
		})
		const account = await buyer.current()
		expect(account.purchased).toBe(0)
	})

	it('should keep the rest of a held pack frozen after a partial refund, until released', async () => {
		// Given: a held pack of 120 coins
		const buyer = await harness.person('partly-refunded')
		const reference = await harness.walletPack(buyer)
		await warn(reference, 'w-partial')
		// When: half its price is refunded
		const reversed = await paymentOperations(catalog).reverse(harness.payload, {
			reference,
			amount: 250,
			cause: 'refund',
			eventId: 're-partial',
		})
		const whileHeld = await buyer.current()
		const frozen = await harness.spend(buyer.userId, 1, 'partial-frozen')
		// Then: a share was reversed, and nothing is spendable while it is held
		expect(reversed).toStrictEqual({ ok: true, value: 'reversed' })
		expect([whileHeld.purchased, frozen.status]).toStrictEqual([0, 402])
		// When: staff release it
		await release(reference, harness.staff.headers)
		const released = await buyer.current()
		const spent = await harness.spend(buyer.userId, 1, 'partial-released')
		// Then: the share not refunded is spendable
		expect(released.purchased).toBeGreaterThan(0)
		expect(released.purchased).toBeLessThan(120)
		expect(spent.status).toBe(200)
	})

	it('should freeze only what is left of a pack spent before the warning', async () => {
		// Given: a pack of 120 coins with 20 spent
		const buyer = await harness.person('partly-spent')
		const reference = await harness.walletPack(buyer)
		const before = await harness.spend(buyer.userId, 20, 'spent-before')
		// When: a warning holds it
		await warn(reference, 'w-spent')
		const frozen = await harness.spend(buyer.userId, 1, 'spent-frozen')
		// Then: the earlier spend stands, and the 100 left are frozen until release
		expect([before.status, frozen.status]).toStrictEqual([200, 402])
		await release(reference, harness.staff.headers)
		const account = await buyer.current()
		expect(account.purchased).toBe(100)
	})

	it('should write nothing for a warning under log', async () => {
		// Given: a pack and a logger to watch
		const buyer = await harness.person('logged')
		const reference = await harness.walletPack(buyer)
		const warning = vi.spyOn(harness.payload.logger, 'warn')
		// When: a warning arrives under `log`
		const applied = await applyWarning(reference, 'w-log', 'log')
		// Then: it is logged, the payment is untouched and no row was added
		expect(applied).toStrictEqual({ ok: true, value: 'ignored' })
		expect(warning).toHaveBeenCalledWith(
			expect.objectContaining({ payment: reference, warningRef: 'w-log' }),
		)
		await expect(reviewOf(reference)).resolves.toBe('none')
		await expect(kindsOf(buyer.account)).resolves.toStrictEqual(['purchase'])
		warning.mockRestore()
	})

	it('should only log a warning for a payment billing did not sell', async () => {
		// Given: no payment for the provider's reference
		const warning = vi.spyOn(harness.payload.logger, 'warn')
		// When: a warning arrives for it
		const status = await warn('unknown', 'w-unknown')
		// Then: it is acknowledged and logged as a payment billing did not sell
		expect(status).toBe(200)
		expect(warning).toHaveBeenCalledWith(
			expect.objectContaining({ providerRef: 'pi_unknown', warningRef: 'w-unknown' }),
		)
		warning.mockRestore()
	})
})

describe('release-review route', () => {
	it('should let only staff release a review', async () => {
		// Given: a held pack
		const buyer = await harness.person('access')
		const reference = await harness.walletPack(buyer)
		await warn(reference, 'w-access')
		// When: its buyer tries to release it, and then staff do
		const refused = await release(reference, buyer.headers)
		const allowed = await release(reference, harness.staff.headers)
		// Then: only staff succeed
		expect([refused.status, allowed.status]).toStrictEqual([403, 200])
		await expect(reviewOf(reference)).resolves.toBe('released')
	})

	it('should refuse to release a payment that is not under review', async () => {
		// Given: a pack no warning named
		const buyer = await harness.person('clean')
		const reference = await harness.walletPack(buyer)
		// When: staff release it, and then an unknown payment
		const none = await release(reference, harness.staff.headers)
		const unknown = await release('nope', harness.staff.headers)
		// Then: the first is a 409 and the second a 404
		expect([none.status, z.unknown().parse(none.body['error'])]).toStrictEqual([
			409,
			expect.objectContaining({ code: 'NOT_UNDER_REVIEW' }),
		])
		expect(unknown.status).toBe(404)
	})

	it('should release a flagged payment without touching the ledger', async () => {
		// Given: a flagged pack
		const buyer = await harness.person('flagrelease')
		const reference = await harness.walletPack(buyer)
		await applyWarning(reference, 'w-fr', 'flag')
		// When: staff release it
		const released = await release(reference, harness.staff.headers)
		// Then: it is released and no review row exists
		expect(released.body['review']).toBe('released')
		await expect(kindsOf(buyer.account)).resolves.toStrictEqual(['purchase'])
	})
})
