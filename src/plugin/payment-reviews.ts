/**
 * @description Staff review of a payment, such as after a provider's early fraud warning. A flagged
 * payment is only marked for review; a held one also has its unspent credits frozen (a `review`
 * ledger row, which the fold reads like an open dispute) until staff release it. A warning is
 * applied once per provider id, and a payment staff released is never reviewed again.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import { appendOnce } from './entries.js'
import { paymentByReference, setPayment, unknownPayment } from './payment-records.js'
import type { PaymentError } from './payment-records.js'
import { slugsOf } from './ports.js'
import { ledgerRow } from './rows.js'

/**
 * @description What billing does with a provider's early fraud warning about a payment it sold:
 * `log` tells an operator, `flag` also marks the payment for staff review, and `hold` also freezes
 * its credits until staff release it.
 */
export type FraudWarnings = 'log' | 'flag' | 'hold'

/** @description What a warning does to its payment when it is acted on. */
export type ReviewMode = Exclude<FraudWarnings, 'log'>

/**
 * @description Marks the payment a provider warning names for staff review once per warning: `flag`
 * only marks it, `hold` also freezes its credits until it is released. A payment already held or
 * released is left as it is.
 */
export async function review(
	payload: Payload,
	input: {
		readonly reference: string
		readonly warningRef: string
		readonly mode: ReviewMode
	},
): Promise<Result<'flagged' | 'held' | 'replayed', PaymentError>> {
	const payment = await paymentByReference(payload, input.reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	if (payment.review === 'released' || payment.review === 'held') {
		return ok('replayed')
	}
	if (input.mode === 'flag') {
		if (payment.review === 'flagged') {
			return ok('replayed')
		}
		await setPayment(payload, payment, { review: 'flagged' })
		return ok('flagged')
	}
	const appended = await appendOnce(payload, {
		accountId: payment.account,
		data: {
			key: `review:${payment.reference}:${input.warningRef}:held`,
			kind: 'review',
			payment: payment.reference,
			review: 'held',
			note: `Held for review: warning ${input.warningRef}`,
		},
	})
	if (!appended.ok) {
		return appended
	}
	// A replay still sets the field, which completes a first attempt that stopped before it.
	await setPayment(payload, payment, { review: 'held' })
	return ok('held')
}

/** @description The key of the row that held a payment, newest first; staff release that warning. */
async function heldKey(payload: Payload, reference: string): Promise<string | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 1,
		sort: '-sequence',
		overrideAccess: true,
		where: {
			and: [
				{ payment: { equals: reference } },
				{ kind: { equals: 'review' } },
				{ review: { equals: 'held' } },
			],
		},
	})
	return found.docs[0] === undefined ? undefined : ledgerRow.parse(found.docs[0]).key
}

/** @description The release key matching a hold's: `…:held` becomes `…:released`. */
const releasedKey = (held: string) => `${held.slice(0, -'held'.length)}released`

/**
 * @description Ends a payment's staff review: a held payment's credits are spendable again, and a
 * flagged one is marked released. Fails with `NOT_UNDER_REVIEW` for a payment that is neither.
 */
export async function releaseReview(
	payload: Payload,
	input: { readonly reference: string },
): Promise<Result<'released', PaymentError>> {
	const payment = await paymentByReference(payload, input.reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	if (payment.review !== 'held' && payment.review !== 'flagged') {
		return err({ code: 'NOT_UNDER_REVIEW', message: 'This payment is not under review.' })
	}
	if (payment.review === 'held') {
		const held = await heldKey(payload, payment.reference)
		const appended = await appendOnce(payload, {
			accountId: payment.account,
			data: {
				key: held === undefined ? `review:${payment.reference}:staff:released` : releasedKey(held),
				kind: 'review',
				payment: payment.reference,
				review: 'released',
				note: 'Review released',
			},
		})
		if (!appended.ok) {
			return appended
		}
	}
	await setPayment(payload, payment, { review: 'released' })
	return ok('released')
}
