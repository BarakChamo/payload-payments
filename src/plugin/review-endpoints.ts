/**
 * @description Billing's staff route to end a payment's review: `POST <base>/payments/:reference/
 * release-review` frees a held payment's credits (or clears a flag) and answers the payment as
 * members see it.
 */

import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'

import { paymentSummarySchema } from '../http.js'
import { fail, privilegedRefusal } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { APPEND_ATTEMPTS } from './entries.js'
import { paymentSummary } from './history.js'
import { paymentOperations } from './payments.js'
import { retryTransient } from './write-conflicts.js'

const route = z.object({ reference: z.string().min(1) })

/** @description How each reason a release fails answers. */
const STATUSES: ReadonlyMap<string, number> = new Map([
	['UNKNOWN_PAYMENT', 404],
	['BILLING_BUSY', 503],
])

/**
 * @description Staff end a payment's review, such as one a fraud warning opened: a held payment's
 * credits are spendable again. Answers the payment as members see it.
 */
async function release(input: BillingEndpointInput, request: PayloadRequest) {
	const refused = await privilegedRefusal(
		input,
		request,
		input.access.payments,
		'Only staff release payments from review.',
	)
	if (refused !== undefined) {
		return refused
	}
	const parsed = route.safeParse(request.routeParams)
	if (!parsed.success) {
		return fail(404, 'UNKNOWN_PAYMENT', 'No such payment.')
	}
	const released = await retryTransient(
		async () =>
			paymentOperations(input.catalog).releaseReview(request.payload, {
				reference: parsed.data.reference,
			}),
		APPEND_ATTEMPTS,
	)
	if (!released.ok) {
		const { code, message } = released.error
		return fail(STATUSES.get(code) ?? 409, code, message)
	}
	const payment = await paymentSummary(request.payload, parsed.data.reference)
	return payment === undefined
		? fail(404, 'UNKNOWN_PAYMENT', 'No such payment.')
		: Response.json(paymentSummarySchema.parse(payment))
}

/** @description The review route for a billing runtime. */
export function reviewEndpoints(input: BillingEndpointInput): Endpoint[] {
	return [
		{
			handler: async (request) => release(input, request),
			method: 'post',
			path: '/payments/:reference/release-review',
		},
	]
}
