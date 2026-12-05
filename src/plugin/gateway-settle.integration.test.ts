/**
 * @description Settling gateway payments after checkout, on the test host with the test gateways:
 * refunds asked of the gateway and reversed once its refund notice arrives, and reconcile runs that
 * confirm lost notices, fail expired payments and take a bounded batch, least recently checked
 * first.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeTestPayload } from './credits-test-support.js'
import { gatewayHarness, gatewayHost, reportBody, suiteGateways } from './gateway-harness.js'
import { paymentByReference } from './payment-records.js'

const { wallet, shared } = suiteGateways()
let payload: Payload
const { call, notify, buyer, pending, age, reconcile } = gatewayHarness(() => payload)

beforeAll(async () => {
	payload = await gatewayHost([wallet.gateway, shared.gateway])
})

afterAll(async () => {
	await closeTestPayload(payload)
})

describe('refunds through a gateway', () => {
	it('should ask the gateway to refund and reverse once when its refund notice arrives', async () => {
		// Given: a paid wallet pack and a staff member
		const person = await buyer('Barbara')
		const staff = await buyer('Frances', 'admin')
		const reference = await pending(person)
		wallet.pay(reference)
		await notify('wallet', wallet.notice({ type: 'payment', reference }))
		// When: staff refund it, and the wallet reports the refund twice
		const requested = await call(`/payments/${reference}/refund`, {
			headers: staff.headers,
			body: {},
		})
		const before = await person.purchased()
		const refund = {
			type: 'refund',
			providerRef: `pi_${reference}`,
			refundRef: 're_1',
			amount: 750_000,
			succeeded: true,
		}
		await notify('wallet', wallet.notice(refund))
		await notify('wallet', wallet.notice(refund))
		// Then: the wallet was asked once, and the credits went when it confirmed, once
		expect(requested.body).toStrictEqual({ status: 'requested' })
		expect(wallet.refunds).toStrictEqual([
			{ providerRef: `pi_${reference}`, amount: 750_000, refunded: 0 },
		])
		expect([before, await person.purchased()]).toStrictEqual([120, 0])
	})

	it('should tell the gateway what was already refunded when staff refund the rest', async () => {
		// Given: a paid wallet pack, a quarter of it refunded and reported by the wallet
		const person = await buyer('Mary')
		const staff = await buyer('Annie', 'admin')
		const reference = await pending(person)
		wallet.pay(reference)
		await notify('wallet', wallet.notice({ type: 'payment', reference }))
		await call(`/payments/${reference}/refund`, {
			headers: staff.headers,
			body: { amount: 187_500 },
		})
		await notify(
			'wallet',
			wallet.notice({
				type: 'refund',
				providerRef: `pi_${reference}`,
				refundRef: 're_quarter',
				amount: 187_500,
				succeeded: true,
			}),
		)
		// When: staff refund what is left
		await call(`/payments/${reference}/refund`, { headers: staff.headers, body: {} })
		// Then: the second request asks for the rest and says how much was refunded before it, which
		// a gateway that charged more than billing quoted, such as for tax, converts from
		expect(
			wallet.refunds.filter((refund) => refund.providerRef === `pi_${reference}`),
		).toStrictEqual([
			{ providerRef: `pi_${reference}`, amount: 187_500, refunded: 0 },
			{ providerRef: `pi_${reference}`, amount: 562_500, refunded: 187_500 },
		])
	})
})

describe('reconcile', () => {
	it('should refuse a caller without the scheduler’s secret', async () => {
		// Given / When: reconcile is called with a wrong secret and with none
		const [wrong, none] = await Promise.all([reconcile('guess'), call('/payments/reconcile')])
		// Then: both are refused
		expect([wrong.status, none.status]).toStrictEqual([401, 401])
	})

	it('should confirm a lost notice, fail an expired payment, and take a bounded batch', async () => {
		// Given: a paid payment whose notice was lost, an unpaid one past its quote, and a third waiting
		const person = await buyer('Lynn')
		const lost = await pending(person)
		const expired = await pending(person)
		const waiting = await pending(person)
		wallet.pay(lost)
		await age(lost, { createdHoursAgo: 3 })
		await age(expired, { createdHoursAgo: 2.5, quoteHoursAgo: 2 })
		await age(waiting, { createdHoursAgo: 2 })
		// When: reconcile runs twice with a batch of two
		const firstRun = await reconcile()
		const secondRun = await reconcile()
		const first = reportBody.parse(firstRun.body)
		const second = reportBody.parse(secondRun.body)
		// Then: the oldest two settle first, the third is checked next, and the coins arrive once
		expect(first).toMatchObject({ checked: 2, confirmed: 1, failed: 1 })
		expect(second).toMatchObject({ checked: 1, unchanged: 1 })
		await expect(paymentByReference(payload, expired)).resolves.toMatchObject({ status: 'failed' })
		const waited = await paymentByReference(payload, waiting)
		expect(waited?.lastCheckedAt).toBeInstanceOf(Date)
		await expect(person.purchased()).resolves.toBe(120)
	})
})
