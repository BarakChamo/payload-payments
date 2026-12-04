/**
 * @description `defineGateway`: the checks every payment gateway shares, around the provider's own
 * calls. Before any call it refuses a malformed request, a currency the gateway does not charge
 * and an amount under its minimum, and fits the checkout's expiry into the gateway's range. After
 * each call it refuses a hosted page that is not `https:` and a lookup answer about another
 * payment, and lower-cases what the provider reports. A provider that throws is unavailable.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import { z } from 'zod'

import { currencyCode, normalizeCurrency } from '../money.js'
import { sells } from './contract.js'
import type {
	CheckoutRequest,
	GatewayError,
	NoticeError,
	PaymentGateway,
	PaymentOutcome,
} from './contract.js'

const checkoutRequest = z.object({
	reference: z.string().regex(/^[A-Za-z0-9]{1,64}$/u),
	amount: z.int().positive(),
	currency: currencyCode,
	description: z.string().min(1).max(200),
	customer: z.object({
		id: z.string().min(1),
		name: z.string(),
		reference: z.string().min(1).optional(),
	}),
	returnUrl: z.url(),
	noticeUrl: z.url(),
	expiresAt: z.date().optional(),
})

const MINUTE = 60_000

/** @description A gateway error with a message safe to show. */
export function gatewayError(
	provider: string,
	code: GatewayError['code'],
	message: string,
	providerCode?: string,
): GatewayError {
	return { code, provider, message, ...(providerCode === undefined ? {} : { providerCode }) }
}

/** @description A close time inside a range of minutes from now; the latest when none is wanted. */
function within(
	range: NonNullable<PaymentGateway['expiry']>,
	wanted: Date | undefined,
	now: number,
) {
	const earliest = now + range.minMinutes * MINUTE
	const latest = now + range.maxMinutes * MINUTE
	const target = wanted?.getTime() ?? latest
	return new Date(Math.min(Math.max(target, earliest), latest))
}

/** @description The checkout's close time inside the gateway's range, or none without one. */
const fittedExpiry = (gateway: PaymentGateway, wanted: Date | undefined, now = Date.now()) =>
	gateway.expiry === undefined ? undefined : within(gateway.expiry, wanted, now)

/** @description What a request cannot be, before the provider is called. */
function refusal(gateway: PaymentGateway, request: CheckoutRequest): GatewayError | undefined {
	const { provider } = gateway
	if (!sells(gateway, request.currency)) {
		return gatewayError(
			provider,
			'UNSUPPORTED_CURRENCY',
			`${provider} does not charge in ${request.currency.toUpperCase()}.`,
		)
	}
	const minimum = gateway.minimums?.[request.currency]
	if (minimum !== undefined && request.amount < minimum) {
		return gatewayError(
			provider,
			'BELOW_MINIMUM',
			`${provider} charges at least ${String(minimum)} in ${request.currency.toUpperCase()} minor units.`,
		)
	}
	return undefined
}

/** @description Runs a provider call, turning a throw into `PROVIDER_UNAVAILABLE`. */
async function guarded<T>(
	provider: string,
	call: () => Promise<Result<T, GatewayError>>,
): Promise<Result<T, GatewayError>> {
	try {
		return await call()
	} catch {
		return err(
			gatewayError(
				provider,
				'PROVIDER_UNAVAILABLE',
				`${provider} is unavailable. Try again shortly.`,
			),
		)
	}
}

/** @description A lookup answer checked against the payment it was asked about. */
function checkedOutcome(
	provider: string,
	reference: string,
	outcome: PaymentOutcome,
): Result<PaymentOutcome, GatewayError> {
	if (outcome.reference !== reference) {
		return err(
			gatewayError(provider, 'INVALID_RESPONSE', `${provider} answered about another payment.`),
		)
	}
	return ok(
		outcome.status === 'paid'
			? { ...outcome, currency: normalizeCurrency(outcome.currency) }
			: outcome,
	)
}

/**
 * @description A gateway with the shared checks around a provider's own calls.
 *
 * @example
 * 	export const paystack = defineGateway({ provider: 'paystack', currencies: ['ngn'], ... })
 */
export function defineGateway(gateway: PaymentGateway): PaymentGateway {
	const { provider } = gateway
	return {
		...gateway,
		currencies: gateway.currencies.map(normalizeCurrency),
		startCheckout: async (input) => {
			const parsed = checkoutRequest.safeParse(input)
			if (!parsed.success) {
				return err(gatewayError(provider, 'INVALID_REQUEST', 'The checkout request is incomplete.'))
			}
			const expiresAt = fittedExpiry(gateway, parsed.data.expiresAt)
			const { expiresAt: _wanted, ...rest } = parsed.data
			const request: CheckoutRequest = {
				...rest,
				...(expiresAt === undefined ? {} : { expiresAt }),
			}
			const refused = refusal(gateway, request)
			if (refused !== undefined) {
				return err(refused)
			}
			const started = await guarded(provider, async () => gateway.startCheckout(request))
			if (started.ok && !started.value.redirectUrl.startsWith('https://')) {
				return err(
					gatewayError(
						provider,
						'INVALID_RESPONSE',
						`${provider} returned an unsafe checkout page.`,
					),
				)
			}
			return started
		},
		lookup: async (keys) => {
			const answered = await guarded(provider, async () => gateway.lookup(keys))
			return answered.ok ? checkedOutcome(provider, keys.reference, answered.value) : answered
		},
		readNotice: async (notice) => {
			try {
				return await gateway.readNotice(notice)
			} catch {
				const malformed: NoticeError = {
					code: 'MALFORMED',
					message: 'The notice could not be read.',
				}
				return err(malformed)
			}
		},
		...(gateway.refund === undefined
			? {}
			: {
					refund: async (request) =>
						Number.isInteger(request.amount) &&
						request.amount > 0 &&
						Number.isInteger(request.refunded) &&
						request.refunded >= 0
							? guarded(provider, async () => gateway.refund?.(request) ?? ok(undefined))
							: err(
									gatewayError(
										provider,
										'INVALID_REQUEST',
										'A refund needs a positive amount and what was refunded before it.',
									),
								),
				}),
	}
}
