/**
 * @description Billing's HTTP surface under the host's Payload API (`<api>/billing/*` by default):
 * the caller's accounts and balances, debits from the service account (metered or
 * priced by the product) and reservations, plus the subscription endpoints
 * (`subscription-endpoints.ts`) and the commerce endpoints (`commerce-endpoints.ts`). Each handler
 * authenticates, parses, calls one operation and maps its result.
 */

import type { Endpoint, Payload } from 'payload'
import { z } from 'zod'

import { accountReads } from './account-reads.js'
import { membershipIn, resolvePayer } from './accounts.js'
import type { Account } from './accounts.js'
import { commerceEndpoints } from './commerce-endpoints.js'
import { RESERVED_KEYS, bodyOf, fail, privilegedRefusal, signedIn } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { debit } from './ledger.js'
import { accountsOf } from './ports.js'
import { endReservation, ledgerEntry, reservationOf } from './reservations.js'
import { subscriptionEndpoints } from './subscription-endpoints.js'
import { subscriptionOf } from './subscription-records.js'
import type { SubscriptionRecord } from './subscription-records.js'

export type { BillingEndpointInput } from './endpoint-support.js'

const debitBase = z.object({
	accountId: z.union([z.string(), z.number()]).transform(String).optional(),
	key: z
		.string()
		.min(1)
		.max(200)
		.refine((key) => !RESERVED_KEYS.test(key)),
	userId: z.union([z.string(), z.number()]).transform(String),
})
const debitSchema = z.union([
	debitBase.extend({
		reserve: z.boolean().default(false),
		meter: z.string().min(1),
		quantity: z.number().positive(),
	}),
	// A product-priced debit: the cost comes from the product's own server-side price data.
	debitBase.extend({ credits: z.number().positive(), label: z.string().min(1).max(200) }),
])

/**
 * @description The live subscription that bills the account's overage, when its provider reports
 * usage.
 */
async function overageSubscription(
	input: BillingEndpointInput,
	payload: Payload,
	account: Account,
): Promise<SubscriptionRecord | undefined> {
	const provider = input.subscriptions
	if (provider?.reportUsage === undefined) {
		return undefined
	}
	const subscription = await subscriptionOf(payload, account.id)
	return subscription?.provider === provider.name ? subscription : undefined
}

/** @description Bills overage on the subscription; a failure is logged, since the ledger keeps it. */
async function reportOverage(
	input: BillingEndpointInput,
	payload: Payload,
	usage: {
		readonly account: Account
		readonly subscription: SubscriptionRecord
		readonly key: string
		readonly meter: string
		readonly quantity: number
	},
): Promise<void> {
	try {
		await input.subscriptions?.reportUsage?.({ payload, ...usage })
	} catch (error) {
		// The ledger keeps the overage; an operator can replay it from there.
		payload.logger.error({ err: error, key: usage.key, msg: 'Overage report failed' })
	}
}

/** @description The billing endpoints, with paths relative to the base path. */
function routes(input: BillingEndpointInput): Endpoint[] {
	const { catalog } = input
	return [
		...accountReads(catalog, input.subscriptions, input.gateways),
		...subscriptionEndpoints(input),
		{
			handler: async (request) => {
				const refused = await privilegedRefusal(
					input,
					request,
					input.access.usage,
					'Only the service account records usage.',
				)
				if (refused !== undefined) {
					return refused
				}
				const body = debitSchema.safeParse(await bodyOf(request))
				if (!body.success) {
					return fail(
						400,
						'INVALID_REQUEST',
						'A userId, a key, and a meter and quantity or credits and a label are required.',
					)
				}
				const { payload } = request
				const user = await accountsOf(payload).userById(payload, body.data.userId)
				if (user === undefined) {
					return fail(404, 'NO_BILLING_ACCOUNT', 'That user does not exist.')
				}
				const payer = await resolvePayer(payload, catalog, { accountId: body.data.accountId, user })
				if (!payer.ok) {
					return fail(
						payer.error.code === 'NOT_A_MEMBER' ? 403 : 404,
						payer.error.code,
						payer.error.message,
					)
				}
				const billed = await overageSubscription(input, payload, payer.value)
				const charge =
					'meter' in body.data
						? {
								meter: body.data.meter,
								quantity: body.data.quantity,
								reserve: body.data.reserve,
							}
						: { credits: body.data.credits, label: body.data.label }
				const result = await debit(payload, catalog, {
					...charge,
					account: payer.value,
					key: body.data.key,
					overageBilling: billed !== undefined,
				})
				if (!result.ok) {
					const statuses = {
						FEATURE_LOCKED: 403,
						QUOTA_EXHAUSTED: 429,
						UNKNOWN_METER: 400,
						INSUFFICIENT_CREDITS: 402,
						KEY_CONFLICT: 409,
						BILLING_BUSY: 503,
						INVALID_RESERVATION: 400,
					}
					return Response.json({ error: result.error }, { status: statuses[result.error.code] })
				}
				const { allocation, replayed } = result.value
				if (!replayed && allocation.overage > 0 && billed !== undefined && 'meter' in charge) {
					await reportOverage(input, payload, {
						account: payer.value,
						subscription: billed,
						key: body.data.key,
						meter: charge.meter,
						quantity: allocation.overage,
					})
				}
				const { draws: _draws, ...paid } = allocation
				return Response.json({
					account: { id: payer.value.id, type: payer.value.type },
					...result.value,
					allocation: paid,
				})
			},
			method: 'post',
			path: '/debit',
		},
		{
			method: 'get',
			path: '/reservations/:id',
			handler: async (request) => {
				const user = signedIn(request)
				if (!user) {
					return fail(401, 'UNAUTHENTICATED', 'Sign in to view a reservation.')
				}
				const row = await ledgerEntry(request.payload, String(request.routeParams?.['id']))
				if (
					!row ||
					typeof row.operation !== 'string' ||
					!(await membershipIn(request.payload, user.id, row.account))
				) {
					return fail(404, 'NOT_FOUND', 'Reservation missing.')
				}
				// Reading it fails a lapsed reservation under its policy.
				const current = await reservationOf(request.payload, input.catalog, row.key)
				const released = current !== undefined && current.status !== 'held' && current.capturedQuantity === 0
				return Response.json({ released })
			},
		},
		{
			method: 'post',
			path: '/release',
			handler: async (request) => {
				const refused = await privilegedRefusal(
					input,
					request,
					input.access.usage,
					'Service key required.',
				)
				if (refused !== undefined) {
					return refused
				}
				const body = z
					.object({ reservation: z.string().startsWith('hold:') })
					.safeParse(await bodyOf(request))
				if (!body.success) {
					return fail(400, 'INVALID_REQUEST', 'Reservation required.')
				}
				const released = await endReservation(request.payload, input.catalog, {
					reservation: body.data.reservation,
					ending: { kind: 'release' },
				})
				if (!released.ok && released.error.code === 'UNKNOWN_RESERVATION') {
					return fail(404, 'UNKNOWN_RESERVATION', 'Reservation missing.')
				}
				if (!released.ok && released.error.code === 'BILLING_BUSY') {
					return fail(503, 'BILLING_BUSY', released.error.message)
				}
				return Response.json({ released: released.ok })
			},
		},
		...commerceEndpoints(input),
	]
}

/** @description The billing endpoints for a catalog, mounted under `input.basePath`. */
export function billingEndpoints(input: BillingEndpointInput): Endpoint[] {
	return routes(input).map((endpoint) =>
		Object.assign(endpoint, { path: `${input.basePath}${endpoint.path}` }),
	)
}
