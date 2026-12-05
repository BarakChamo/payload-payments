/**
 * @description Payments for credit packs, independent of the provider that took them. A payment is
 * created pending with a snapshot of its quote (pack, grants, amount, currency, rate), so a
 * confirmed payment grants what the buyer was shown even after the catalog or rates change.
 * Confirmation issues its lots once; refunds and chargebacks reverse a share of them, keyed by the
 * provider's event; a dispute freezes them until it closes, and so can a fraud warning until
 * staff release the payment. The ledger is the record of credits;
 * this collection is the record of money, and its `refunded` total is recomputed from the reversal
 * rows.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import { normalizeCurrency } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { appendOnce } from './entries.js'
import {
	paymentByProviderRef,
	paymentByReference,
	setPayment,
	unknownPayment,
} from './payment-records.js'
import type { PaymentError, PaymentRecord } from './payment-records.js'
import { reverse } from './payment-reversals.js'
import { releaseReview, review } from './payment-reviews.js'
import { issueCredits } from './purchases.js'

export { createPayment, paymentByReference } from './payment-records.js'
export type { PaymentRecord } from './payment-records.js'

/**
 * @description How long after its quote expired a payment may still be confirmed: a buyer who paid
 * just before the checkout closed is not refused while the provider reports late.
 */
const LATE_PAYMENT_GRACE_MS = 60 * 60_000

/** @description After this, a payment that was never paid is failed, and paying it grants nothing. */
export const lateAfter = (payment: Pick<PaymentRecord, 'quoteExpiresAt'>) =>
	new Date(payment.quoteExpiresAt.getTime() + LATE_PAYMENT_GRACE_MS)

/**
 * @description Grants a confirmed payment's credits exactly once. When the provider reports what it
 * charged, it must match the quote, and a payment first confirmed well after its quote expired is
 * refused: both grant nothing and are for an operator to resolve.
 */
async function confirm(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly reference: string
		readonly provider: string
		readonly providerRef?: string | undefined
		readonly amount?: number | undefined
		readonly currency?: string | undefined
		/** @description When the provider took the money; now when it does not say. */
		readonly paidAt?: Date | undefined
	},
): Promise<Result<'confirmed' | 'replayed', PaymentError>> {
	const payment = await paymentByReference(payload, input.reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	const charged =
		(input.amount === undefined || input.amount === payment.amount) &&
		(input.currency === undefined || normalizeCurrency(input.currency) === payment.currency)
	if (payment.provider !== input.provider || !charged) {
		return err({ code: 'PAYMENT_MISMATCH', message: 'The provider reported a different charge.' })
	}
	const paidAt = input.paidAt ?? new Date()
	if (payment.status !== 'confirmed' && paidAt > lateAfter(payment)) {
		return err({ code: 'PAYMENT_LATE', message: 'The payment arrived after its quote closed.' })
	}
	const issued = await issueCredits(payload, catalog, {
		accountId: payment.account,
		key: `payment:${payment.reference}`,
		grants: payment.grants,
		kind: 'purchase',
		reason: 'purchase',
		payment: payment.reference,
		label: payment.label,
		note: `${payment.provider} ${payment.providerRef ?? input.providerRef ?? ''}`.trim(),
	})
	if (!issued.ok) {
		return issued
	}
	if (payment.status !== 'confirmed') {
		await setPayment(payload, payment, {
			status: 'confirmed',
			confirmedAt: new Date().toISOString(),
			...(input.providerRef === undefined ? {} : { providerRef: input.providerRef }),
		})
	}
	return ok(issued.value === 'issued' ? 'confirmed' : 'replayed')
}

/** @description Records that a pending payment will not complete. */
async function fail(payload: Payload, reference: string): Promise<Result<void, PaymentError>> {
	const payment = await paymentByReference(payload, reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	if (payment.status === 'pending') {
		await setPayment(payload, payment, { status: 'failed' })
	}
	return ok(undefined)
}

/**
 * @description Records a dispute's progress once per provider event. Opening freezes the payment's
 * lots; winning releases them; losing releases and then charges back what the payment has left.
 */
async function dispute(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly reference: string
		readonly eventId: string
		readonly state: 'opened' | 'won' | 'lost'
	},
): Promise<Result<'recorded' | 'replayed', PaymentError>> {
	const payment = await paymentByReference(payload, input.reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	const appended = await appendOnce(payload, {
		accountId: payment.account,
		data: {
			key: `dispute:${payment.reference}:${input.eventId}:${input.state}`,
			kind: 'dispute',
			payment: payment.reference,
			dispute: input.state,
			note: `Dispute ${input.state}`,
		},
	})
	if (!appended.ok) {
		return appended
	}
	await setPayment(payload, payment, {
		dispute: input.state === 'opened' ? 'open' : input.state,
	})
	if (input.state === 'lost') {
		const charged = await reverse(payload, catalog, {
			reference: payment.reference,
			amount: payment.amount,
			cause: 'chargeback',
			eventId: input.eventId,
		})
		if (!charged.ok && charged.error.code !== 'NOT_REFUNDABLE') {
			return charged
		}
	}
	return ok(appended.value.replayed ? 'replayed' : 'recorded')
}

/**
 * @description What provider adapters call when a payment's state changes; every call is
 * idempotent.
 */
export interface PaymentOperations {
	readonly confirm: (
		payload: Payload,
		input: Parameters<typeof confirm>[2],
	) => ReturnType<typeof confirm>
	readonly fail: (payload: Payload, reference: string) => ReturnType<typeof fail>
	readonly reverse: (
		payload: Payload,
		input: Parameters<typeof reverse>[2],
	) => ReturnType<typeof reverse>
	readonly dispute: (
		payload: Payload,
		input: Parameters<typeof dispute>[2],
	) => ReturnType<typeof dispute>
	readonly review: (
		payload: Payload,
		input: Parameters<typeof review>[1],
	) => ReturnType<typeof review>
	readonly releaseReview: (
		payload: Payload,
		input: Parameters<typeof releaseReview>[1],
	) => ReturnType<typeof releaseReview>
	readonly byProviderRef: (
		payload: Payload,
		provider: string,
		providerRef: string,
	) => Promise<PaymentRecord | undefined>
}

/** @description The payment operations for a catalog. */
export function paymentOperations(catalog: BillingCatalog): PaymentOperations {
	return {
		confirm: async (payload, input) => confirm(payload, catalog, input),
		fail,
		reverse: async (payload, input) => reverse(payload, catalog, input),
		dispute: async (payload, input) => dispute(payload, catalog, input),
		review,
		releaseReview,
		byProviderRef: paymentByProviderRef,
	}
}
