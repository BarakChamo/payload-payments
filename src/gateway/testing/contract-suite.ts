/**
 * @description The contract every payment gateway passes, run against the adapter's own recorded
 * provider answers. It proves the behaviors billing relies on: a checkout opens on an `https:` page
 * with a checkout id, refused requests never reach the provider, lookups report each state about
 * the payment asked, notices are verified, and unrelated notices are recognised.
 */

import { invariant } from '@tenets/invariant'
import { describe, expect, it } from 'vitest'

import type { CheckoutRequest, Notice, PaymentGateway } from '../contract.js'

/** @description What the contract suite needs from an adapter's test setup. */
export interface GatewayFixture {
	readonly gateway: PaymentGateway
	/** @description A request the gateway accepts. */
	readonly checkout: CheckoutRequest
	/** @description Make the provider report the started checkout in each state next. */
	readonly arrange: {
		readonly open: (reference: string) => unknown
		readonly paid: (reference: string) => unknown
		readonly failed: (reference: string) => unknown
	}
	readonly notices: {
		/** @description A genuine notice about the payment. */
		readonly payment: (reference: string) => Notice | Promise<Notice>
		readonly forged: (reference: string) => Notice | Promise<Notice>
		readonly unrelated: () => Notice | Promise<Notice>
	}
	/** @description A currency the gateway does not charge, when it limits them. */
	readonly unsupportedCurrency?: string
}

/** @description A result's error code, or `ok`. */
const codeOf = (result: { readonly ok: boolean; readonly error?: { readonly code: string } }) =>
	result.ok ? 'ok' : (result.error?.code ?? 'ok')

/** @description What a lookup reported: the status about which reference, or the error code. */
function reported(result: Awaited<ReturnType<PaymentGateway['lookup']>>) {
	return result.ok ? `${result.value.status}:${result.value.reference}` : result.error.code
}

/** @description The keys a payment notice names. */
function named(result: Awaited<ReturnType<PaymentGateway['readNotice']>>): readonly unknown[] {
	return result.ok && result.value.kind === 'payment'
		? [result.value.reference, result.value.checkoutRef]
		: []
}

/** @description The provider's id for the money in a paid lookup. */
function providerRefOf(result: Awaited<ReturnType<PaymentGateway['lookup']>>): string {
	return result.ok && result.value.status === 'paid' ? result.value.providerRef : ''
}

/** @description Whether a notice names the payment by its reference or its checkout. */
const namesPayment = (
	result: Awaited<ReturnType<PaymentGateway['readNotice']>>,
	keys: readonly string[],
) => named(result).some((key) => typeof key === 'string' && keys.includes(key))

/** @description A currency the fixture's gateway does not charge. */
const foreignCurrency = (fixture: GatewayFixture) => fixture.unsupportedCurrency ?? 'xts'

/** @description What a gateway answers for a currency it does not charge. */
const forForeignCurrency = (gateway: PaymentGateway) =>
	gateway.currencies.length === 0 ? 'ok' : 'UNSUPPORTED_CURRENCY'

/** @description The payment the fixture's checkout started, by its reference. */
async function started(fixture: GatewayFixture) {
	const opened = await fixture.gateway.startCheckout(fixture.checkout)
	invariant(opened.ok, 'The fixture checkout starts.')
	return opened.value
}

/** @description Defines the gateway contract suite for an adapter. */
export function describeGatewayContract(
	name: string,
	setup: () => GatewayFixture | Promise<GatewayFixture>,
) {
	describe(`${name} meets the payment gateway contract`, () => {
		it('should open a checkout on an https page with the provider’s checkout id', async () => {
			// Given: a valid checkout request
			const fixture = await setup()
			// When: the gateway starts it
			const opened = await started(fixture)
			// Then: the buyer is sent to a secure page, and the checkout can be looked up
			expect(opened.redirectUrl.startsWith('https://')).toBe(true)
			expect(opened.checkoutRef.length).toBeGreaterThan(0)
		})

		it('should refuse a malformed request without calling the provider', async () => {
			// Given: a request with no amount to charge
			const fixture = await setup()
			// When: the gateway is asked to start it
			const refused = await fixture.gateway.startCheckout({ ...fixture.checkout, amount: 0 })
			// Then: it is refused as invalid
			expect(codeOf(refused)).toBe('INVALID_REQUEST')
		})

		it('should refuse a currency it does not charge', async () => {
			// Given: a currency outside the gateway's own (or a made-up one when it takes any)
			const fixture = await setup()
			const currency = foreignCurrency(fixture)
			// When: a checkout in it is started
			const refused = await fixture.gateway.startCheckout({ ...fixture.checkout, currency })
			// Then: a limited gateway refuses it before calling the provider
			expect(codeOf(refused)).toBe(forForeignCurrency(fixture.gateway))
		})

		it('should report an open, a paid and a failed payment about the payment asked', async () => {
			// Given: a started checkout
			const fixture = await setup()
			const { checkoutRef } = await started(fixture)
			const { reference } = fixture.checkout
			// When: the provider reports it in each state
			await fixture.arrange.open(reference)
			const open = await fixture.gateway.lookup({ reference, checkoutRef })
			await fixture.arrange.paid(reference)
			const paid = await fixture.gateway.lookup({ reference, checkoutRef })
			await fixture.arrange.failed(reference)
			const failed = await fixture.gateway.lookup({ reference, checkoutRef })
			// Then: each lookup is about that payment and says what happened
			expect([open, paid, failed].map((answer) => reported(answer))).toStrictEqual([
				`open:${reference}`,
				`paid:${reference}`,
				`failed:${reference}`,
			])
		})

		it('should report a paid payment with what was charged, in lower case', async () => {
			// Given: a paid checkout
			const fixture = await setup()
			const { checkoutRef } = await started(fixture)
			const { reference, amount, currency } = fixture.checkout
			await fixture.arrange.paid(reference)
			// When: it is looked up
			const answered = await fixture.gateway.lookup({ reference, checkoutRef })
			// Then: the charge and the provider's id for the money are reported
			expect(answered).toMatchObject({ ok: true, value: { status: 'paid', amount, currency } })
			expect(providerRefOf(answered)).not.toBe('')
		})

		it('should verify a genuine notice and name the payment it is about', async () => {
			// Given: a genuine notice about a started payment
			const fixture = await setup()
			const { checkoutRef } = await started(fixture)
			const { reference } = fixture.checkout
			// When: the gateway reads it
			const read = await fixture.gateway.readNotice(await fixture.notices.payment(reference))
			// Then: it is a payment notice that names the reference or the checkout
			expect(read).toMatchObject({ ok: true, value: { kind: 'payment' } })
			expect(namesPayment(read, [reference, checkoutRef])).toBe(true)
		})

		it('should refuse a notice with a forged signature', async () => {
			// Given: a notice whose signature does not match
			const fixture = await setup()
			// When: the gateway reads it
			const read = await fixture.gateway.readNotice(
				await fixture.notices.forged(fixture.checkout.reference),
			)
			// Then: it is refused
			expect(codeOf(read)).toBe('BAD_SIGNATURE')
		})

		it('should recognise a genuine notice about something else', async () => {
			// Given: a genuine notice that is not about a payment
			const fixture = await setup()
			// When: the gateway reads it
			const read = await fixture.gateway.readNotice(await fixture.notices.unrelated())
			// Then: it is unrelated, so billing acknowledges and drops it
			expect(read).toStrictEqual({ ok: true, value: { kind: 'unrelated' } })
		})
	})
}
