/**
 * @description Behavior tests for `defineGateway`: what it refuses before calling the provider,
 * how it fits a checkout's expiry into the provider's range, and what it refuses or normalizes in
 * the provider's answers.
 */

import { ok } from '@tenets/result'
import { describe, expect, it, vi } from 'vitest'

import type { CheckoutRequest, PaymentGateway, PaymentOutcome } from './contract.js'
import { defineGateway } from './define.js'
import { constantTimeEqual, hmac } from './signatures.js'

const request: CheckoutRequest = {
	reference: '0123456789abcdef0123456789abcdef',
	amount: 5000,
	currency: 'ngn',
	description: 'Coins',
	customer: { id: '7', name: 'Ada' },
	returnUrl: 'https://app.example/?billing=open',
	noticeUrl: 'https://app.example/api/billing/providers/fake/webhook',
}
const MINUTE = 60_000

/** @description A provider whose calls are spies answering as given. */
function provider(fields: Partial<PaymentGateway> = {}, outcome?: PaymentOutcome) {
	const startCheckout = vi.fn<PaymentGateway['startCheckout']>(async () =>
		ok({ redirectUrl: 'https://pay.example/1', checkoutRef: 'chk_1' }),
	)
	const lookup = vi.fn<PaymentGateway['lookup']>(async () =>
		ok(outcome ?? { status: 'open', reference: request.reference, summary: {} }),
	)
	const gateway = defineGateway({
		provider: 'fake',
		currencies: ['ngn'],
		minimums: { ngn: 10_000 },
		startCheckout,
		lookup,
		readNotice: async () => ok({ kind: 'unrelated' }),
		acknowledgement: () => new Response(null),
		...fields,
	})
	return { gateway, startCheckout, lookup }
}

/** @description A result's error code, or `ok`. */
const codeOf = (result: { readonly ok: boolean; readonly error?: { readonly code: string } }) =>
	result.ok ? 'ok' : (result.error?.code ?? 'ok')

/** @description The expiry the provider was asked for, in minutes from now. */
function minutesAhead(spy: ReturnType<typeof provider>['startCheckout']): number | undefined {
	const asked = spy.mock.calls[0]?.[0].expiresAt
	return asked === undefined ? undefined : Math.round((asked.getTime() - Date.now()) / MINUTE)
}

describe('defineGateway', () => {
	it('should refuse what the provider cannot take without calling it', async () => {
		// Given: a provider that charges NGN, at least ₦100
		const fake = provider()
		// When: it is asked for USD, for ₦50, and for a request with no amount
		const answers = await Promise.all([
			fake.gateway.startCheckout({ ...request, currency: 'usd' }),
			fake.gateway.startCheckout(request),
			fake.gateway.startCheckout({ ...request, amount: 0 }),
		])
		// Then: each is refused for its own reason, and the provider is never called
		expect(answers.map((answer) => codeOf(answer))).toStrictEqual([
			'UNSUPPORTED_CURRENCY',
			'BELOW_MINIMUM',
			'INVALID_REQUEST',
		])
		expect(fake.startCheckout).not.toHaveBeenCalled()
	})

	it('should accept a currency in any case', async () => {
		// Given: a provider that charges NGN
		const fake = provider({ minimums: {} })
		// When: a checkout names it in upper case
		const started = await fake.gateway.startCheckout({ ...request, currency: 'NGN' })
		// Then: the provider is asked in billing's lower case
		expect(started.ok).toBe(true)
		expect(fake.startCheckout.mock.calls[0]?.[0].currency).toBe('ngn')
	})

	it('should fit a checkout’s expiry into the provider’s range, or drop it when there is none', async () => {
		// Given: a provider whose checkouts close between 30 minutes and a day, and one without expiry
		const ranged = provider({ minimums: {}, expiry: { minMinutes: 30, maxMinutes: 1440 } })
		const open = provider({ minimums: {} })
		// When: each is asked to close in 10 minutes
		const soon = new Date(Date.now() + 10 * MINUTE)
		await ranged.gateway.startCheckout({ ...request, expiresAt: soon })
		await open.gateway.startCheckout({ ...request, expiresAt: soon })
		// Then: the ranged one closes at its earliest, and the other is not told to close
		expect([minutesAhead(ranged.startCheckout), minutesAhead(open.startCheckout)]).toStrictEqual([
			30,
			undefined,
		])
	})

	it('should refuse a checkout page that is not https', async () => {
		// Given: a provider that answers with a plain http page
		const fake = provider({
			minimums: {},
			startCheckout: async () => ok({ redirectUrl: 'http://pay.example/1', checkoutRef: 'chk_1' }),
		})
		// When: a checkout starts
		const started = await fake.gateway.startCheckout(request)
		// Then: the page is refused
		expect(codeOf(started)).toBe('INVALID_RESPONSE')
	})

	it('should refuse a lookup answer about another payment and lower-case a paid currency', async () => {
		// Given: one provider that answers about another payment, and one that answers in upper case
		const paid = { status: 'paid' as const, amount: 5000, providerRef: 'tx_1', summary: {} }
		const other = provider({}, { ...paid, reference: 'another', currency: 'ngn' })
		const shouting = provider({}, { ...paid, reference: request.reference, currency: 'NGN' })
		// When: each is asked about the payment
		const [mismatched, normalized] = await Promise.all([
			other.gateway.lookup({ reference: request.reference }),
			shouting.gateway.lookup({ reference: request.reference }),
		])
		// Then: the first is refused and the second reported in lower case
		expect(codeOf(mismatched)).toBe('INVALID_RESPONSE')
		expect(normalized).toMatchObject({ ok: true, value: { currency: 'ngn' } })
	})

	it('should report a provider that throws as unavailable', async () => {
		// Given: a provider whose SDK throws
		const fake = provider({
			lookup: async () => {
				throw new Error('socket hang up')
			},
		})
		// When: it is asked about a payment
		const answered = await fake.gateway.lookup({ reference: request.reference })
		// Then: billing sees an outage to retry, not the SDK's error
		expect(answered).toStrictEqual({
			ok: false,
			error: {
				code: 'PROVIDER_UNAVAILABLE',
				provider: 'fake',
				message: 'fake is unavailable. Try again shortly.',
			},
		})
	})
})

describe('signatures', () => {
	it('should match a genuine signature and refuse a tampered one', () => {
		// Given: a body signed with the shared key
		const signature = hmac('sha512', 'key', '{"event":"charge.success"}')
		// When: it is compared with itself, a tampered copy and a truncated one
		const checks = [signature, `${signature.slice(0, -1)}0`, signature.slice(1)].map((candidate) =>
			constantTimeEqual(candidate, signature),
		)
		// Then: only the genuine one matches
		expect(checks).toStrictEqual([true, false, false])
	})
})
