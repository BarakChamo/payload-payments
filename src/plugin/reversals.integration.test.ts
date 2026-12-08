/**
 * @description Proves refunds, disputes and chargebacks against a real in-memory Payload: staff
 * refunds reverse once, partial refunds absorb spent credits, disputes freeze and release a pack, a
 * lost dispute becomes debt repaid by the next pack, and refunded credits revoke the access they
 * bought.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { balanceOf } from './balance.js'
import { accountOf, bootCredits, catalog } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { purchaseOffer } from './offers.js'
import { paymentByReference, paymentOperations } from './payments.js'

let harness: CreditsHarness
const operations = paymentOperations(catalog)

beforeAll(async () => {
	harness = await bootCredits()
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description Requests a refund of a payment as the caller `headers` sign in. */
async function refund(reference: string, headers: Record<string, string>) {
	return harness.call(`/billing/payments/${reference}/refund`, { headers, body: {} })
}

/** @description The wallet reports a dispute on a payment it took, in a signed notice. */
async function disputeEvent(
	reference: string,
	disputeRef: string,
	state: 'opened' | 'won' | 'lost',
) {
	const notice = harness.wallet.notice({
		type: 'dispute',
		providerRef: `pi_${reference}`,
		disputeRef,
		state,
	})
	return harness.notify(notice)
}

describe('refunds and chargebacks', () => {
	it('should refuse an invalid refund request rather than call the payment unknown', async () => {
		// Given: a confirmed pack, and staff asking to refund a negative amount
		const buyer = await harness.person('turing')
		const reference = await harness.recordPack(buyer.account)
		// When: staff send the invalid request
		const refused = await harness.call(`/billing/payments/${reference}/refund`, {
			headers: harness.staff.headers,
			body: { amount: -1 },
		})
		// Then: the request is refused as invalid, and the payment is untouched
		expect([refused.status, refused.body['error']]).toStrictEqual([
			400,
			expect.objectContaining({ code: 'INVALID_REQUEST' }),
		])
		await expect(paymentByReference(harness.payload, reference)).resolves.toMatchObject({
			refunded: 0,
		})
	})

	// @lat: [[tests#Reversals#Full refund removes an unspent pack once]]
	it('should remove an unspent pack on a full staff refund, once', async () => {
		// Given: an unspent pack recorded by staff
		const buyer = await harness.person('hopper')
		const reference = await harness.recordPack(buyer.account)
		// When: staff refund it, and a buyer tries to as well
		const refused = await refund(reference, buyer.headers)
		const refunded = await refund(reference, harness.staff.headers)
		const again = await refund(reference, harness.staff.headers)
		// Then: only staff refund, the credits are gone and a second refund has nothing left
		expect([refused.status, refunded.body['status'], again.status]).toStrictEqual([
			403,
			'reversed',
			409,
		])
		const account = await buyer.current()
		expect(account.purchased).toBe(0)
		await expect(paymentByReference(harness.payload, reference)).resolves.toMatchObject({
			refunded: 499,
		})
	})

	// @lat: [[tests#Reversals#Partial refund absorbs spent credits]]
	it('should reverse a share for a partial refund and absorb credits already spent', async () => {
		// Given: a pack with 100 of its 120 coins spent
		const buyer = await harness.person('liskov')
		const reference = await harness.recordPack(buyer.account)
		await harness.spend(buyer.userId, 100, 'partial:spend')
		// When: half the payment is refunded, then the rest
		const { payload } = harness
		await operations.reverse(payload, { reference, amount: 249, cause: 'refund', eventId: 're-1' })
		await operations.reverse(payload, { reference, amount: 250, cause: 'refund', eventId: 're-2' })
		// Then: the 20 coins left are removed, the spent ones are written off, and nothing is owed
		const account = await buyer.current()
		expect([account.purchased, account.debt]).toStrictEqual([0, 0])
	})

	// @lat: [[tests#Reversals#Dispute freezes, releases or charges back]]
	it('should freeze a disputed pack, release it when won, and charge back into debt when lost', async () => {
		// Given: a pack of 120 coins paid through the wallet
		const buyer = await harness.person('turing')
		const first = await harness.walletPack(buyer)
		// When: it is disputed and then won
		await disputeEvent(first, 'dp-1', 'opened')
		const frozen = await harness.spend(buyer.userId, 1, 'frozen-spend')
		await disputeEvent(first, 'dp-1', 'won')
		const released = await buyer.current()
		// Then: nothing is spendable while disputed and everything is again once won
		expect([frozen.status, released.purchased]).toStrictEqual([402, 120])
		// When: everything is spent and a second dispute on the pack is lost
		await harness.spend(buyer.userId, 120, 'disputed-spend')
		await disputeEvent(first, 'dp-2', 'opened')
		await disputeEvent(first, 'dp-2', 'lost')
		// Then: the 120 spent coins become debt, which the next pack repays first
		const owing = await buyer.current()
		expect(owing.debt).toBe(120)
		await harness.recordPack(buyer.account, 'chest')
		const after = await buyer.current()
		expect([after.debt, after.purchased]).toStrictEqual([0, 380])
	})

	// @lat: [[tests#Reversals#Refund revokes bought access]]
	it('should revoke access bought with refunded credits', async () => {
		// Given: a day pass bought with a pack's coins
		const buyer = await harness.person('dijkstra')
		const reference = await harness.recordPack(buyer.account)
		await purchaseOffer(harness.payload, catalog, {
			account: accountOf(buyer.account),
			offer: 'day',
			key: 'refunded-pass',
		})
		// When: the pack is refunded
		await operations.reverse(harness.payload, {
			reference,
			amount: 499,
			cause: 'refund',
			eventId: 'rv-1',
		})
		// Then: the access is gone
		const balance = await balanceOf(harness.payload, catalog, buyer.account)
		expect(balance.access.features['vip']).toBe(false)
	})
})
