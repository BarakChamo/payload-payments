/**
 * @description Wire contract for billing commands under the billing base path: service debits and
 * their errors, reservation status, credit-pack checkout, offers bought with credits, and staff
 * refunds. Re-exported by `payload-payments/http`.
 */

import { z } from 'zod'

import { currencyCode } from './money.js'

const accountType = z.enum(['personal', 'team'])
const accessGrant = z.object({ plan: z.string(), expiresAt: z.iso.datetime() })

/** @description How one debit was paid; every field is non-negative. */
export const allocationSchema = z.object({
	included: z.number(),
	overage: z.number(),
	periodCredits: z.number(),
	purchasedCredits: z.number(),
})

/** @description `POST <base>/debit` on success. */
export const debitResponseSchema = z.object({
	account: z.object({ id: z.string(), type: accountType }),
	allocation: allocationSchema,
	replayed: z.boolean(),
	reservation: z.string().optional(),
})
export type DebitResponse = z.infer<typeof debitResponseSchema>

/** @description Why a debit was refused; each is the payer's situation, not an outage. */
export const DEBIT_ERROR_CODES = [
	'INSUFFICIENT_CREDITS',
	'FEATURE_LOCKED',
	'QUOTA_EXHAUSTED',
	'UNKNOWN_METER',
	'NOT_A_MEMBER',
	'NO_BILLING_ACCOUNT',
	'KEY_CONFLICT',
	'BILLING_BUSY',
	'INVALID_RESERVATION',
] as const
export type DebitErrorCode = (typeof DEBIT_ERROR_CODES)[number]

/**
 * @description What a reservation keeps if it fails or lapses: nothing (`release`), everything
 * (`capture`), or that many units of a metered reservation.
 */
export const failurePolicySchema = z.union([
	z.enum(['release', 'capture']),
	z.object({ capture: z.number().positive() }),
])
export type FailurePolicy = z.infer<typeof failurePolicySchema>

/** @description A reservation's terms: how long it lasts and what it keeps on failure. */
export interface ReservationTerms {
	/** @description Minutes until it lapses; its meter's `reservation.ttlMinutes`, or 10. */
	readonly ttlMinutes?: number | undefined
	/** @description What it keeps if it fails or lapses; its meter's, or `release`. */
	readonly onFailure?: FailurePolicy | undefined
}

/**
 * @description `POST <base>/debit`: what the service account charges, to whom, under which key. A
 * metered debit names the meter and quantity; a product-priced one names the credits and a label.
 * Either may reserve until it is captured, under its own terms.
 */
export type DebitRequest = {
	readonly userId: string | number
	readonly accountId?: string | number | undefined
	readonly key: string
	readonly reserve?: boolean
} & ReservationTerms &
	(
		| { readonly meter: string; readonly quantity: number }
		| { readonly credits: number; readonly label: string }
	)

/** @description `POST <base>/release`: whether the reservation was released. */
export const releaseResponseSchema = z.object({ released: z.boolean() })

/** @description Billing's error body; `INSUFFICIENT_CREDITS` adds what was needed and left. */
export const billingErrorResponseSchema = z.object({
	error: z.object({
		available: z.number().optional(),
		code: z.string(),
		message: z.string(),
		required: z.number().optional(),
	}),
})
export type BillingErrorResponse = z.infer<typeof billingErrorResponseSchema>

/** @description Where a reservation stands. */
export const RESERVATION_STATUSES = ['held', 'captured', 'released', 'expired'] as const

/**
 * @description `GET <base>/reservations/:id` and each `POST <base>/reservations/:id/*`: the
 * reservation now. `released` is true once it ended keeping nothing, as before `status` existed.
 */
export const reservationSchema = z.object({
	id: z.string(),
	account: z.string(),
	operation: z.string(),
	meter: z.string().optional(),
	quantity: z.number(),
	credits: z.number(),
	status: z.enum(RESERVATION_STATUSES),
	capturedQuantity: z.number(),
	expiresAt: z.iso.datetime(),
	onFailure: failurePolicySchema,
	released: z.boolean(),
})
export type ReservationResponse = z.infer<typeof reservationSchema>

/** @description The `released` flag alone, for callers written before `reservationSchema`. */
export const reservationStatusSchema = z.object({ released: z.boolean() })

/** @description `POST <base>/reservations/:id/capture`: all of it, or `quantity` units. */
export const captureRequestSchema = z.object({ quantity: z.number().positive().optional() })

/** @description `POST <base>/reservations/:id/extend`: the new lifetime from now. */
export const extendRequestSchema = z.object({ ttlMinutes: z.int().positive() })

/** @description Why ending or extending a reservation was refused. */
export const RESERVATION_ERROR_CODES = [
	'UNKNOWN_RESERVATION',
	'RESERVATION_ENDED',
	'INVALID_RESERVATION',
	'BILLING_BUSY',
] as const

/** @description `POST <base>/credit-packs/checkout`: where to send the browser. */
export const checkoutResponseSchema = z.object({ url: z.url() })

/** @description Accepts numeric Payload ids and normalizes the payer id for checkout. */
export const checkoutRequestSchema = z.object({
	accountId: z.union([z.string(), z.number()]).transform(String),
	pack: z.string().min(1),
	/** @description Defaults to the catalog's primary currency. */
	currency: currencyCode.optional(),
	/** @description Defaults to the first configured provider that accepts the currency. */
	provider: z.string().min(1).optional(),
})
export type CheckoutRequest = z.input<typeof checkoutRequestSchema>

/** @description `POST <base>/offers/purchase`: spend credits on time-limited access. */
export const offerPurchaseRequestSchema = z.object({
	accountId: z.union([z.string(), z.number()]).transform(String),
	offer: z.string().min(1),
	/** @description The caller's idempotency key; a repeat returns the first purchase. */
	key: z.string().min(1).max(200),
})
export type OfferPurchaseRequest = z.input<typeof offerPurchaseRequestSchema>

/** @description A successful offer purchase. */
export const offerPurchaseResponseSchema = z.object({
	grant: accessGrant,
	credits: z.number(),
	replayed: z.boolean(),
})

/** @description `POST <base>/payments/:reference/refund`, staff only. */
export const refundRequestSchema = z.object({
	/** @description Minor units to refund; defaults to everything not yet refunded. */
	amount: z.int().positive().optional(),
})

/** @description A refund's state: providers confirm asynchronously, through their webhook. */
export const refundResponseSchema = z.object({
	status: z.enum(['requested', 'reversed']),
})
