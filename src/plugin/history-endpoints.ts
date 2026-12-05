/**
 * @description An account's billing history: `GET /accounts/:id/ledger`, `/payments` and
 * `/subscription`. Members of the account read their own; callers `access.read` allows (staff) read
 * any. Each answers the shape its `payload-payments/http` schema parses.
 */

import type { Endpoint, PayloadRequest, Where } from 'payload'
import { z } from 'zod'

import { HISTORY_PAGE } from '../http-history.js'
import type { HistoryEntry, PaymentSummary, SubscriptionResponse } from '../http-history.js'
import { membershipIn } from './accounts.js'
import { fail, signedIn } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { allows, slugsOf } from './ports.js'
import { ledgerRow } from './rows.js'
import type { LedgerRow } from './rows.js'
import { SUBSCRIPTION_STATUSES, subscriptionOf } from './subscription-records.js'
import type { SubscriptionRecord } from './subscription-records.js'

const pageQuery = z.object({
	cursor: z.coerce.number().int().optional(),
	limit: z.coerce.number().int().positive().max(HISTORY_PAGE.max).default(HISTORY_PAGE.default),
})

const paymentRow = z.object({
	reference: z.string(),
	provider: z.string(),
	status: z.enum(['pending', 'confirmed', 'failed']),
	pack: z.string(),
	label: z.string(),
	currency: z.string(),
	amount: z.number(),
	refunded: z.number().nullish(),
	dispute: z.enum(['none', 'open', 'won', 'lost']),
	credits: z.number(),
	createdAt: z.coerce.date(),
	confirmedAt: z.coerce.date().nullish(),
})

/** @description The account the route names, or the response refusing the caller. */
async function readableAccount(
	input: BillingEndpointInput,
	request: PayloadRequest,
): Promise<{ readonly account: string; readonly staff: boolean } | { readonly refusal: Response }> {
	const user = signedIn(request)
	if (user === undefined) {
		return { refusal: fail(401, 'UNAUTHENTICATED', 'Sign in to see billing history.') }
	}
	const account = String(request.routeParams?.['id'])
	const staff = await allows(input.access.read, request)
	const visible = staff || (await membershipIn(request.payload, user.id, account)) !== undefined
	return visible
		? { account, staff }
		: { refusal: fail(403, 'FORBIDDEN', 'Only the account’s members can see its history.') }
}

/** @description The page the query asks for, or `undefined` when it is not one. */
function pageOf(request: PayloadRequest) {
	const query = pageQuery.safeParse(Object.fromEntries(request.searchParams))
	return query.success ? query.data : undefined
}

/** @description A ledger row as members see it. */
function historyEntry(row: LedgerRow): HistoryEntry {
	const optional = (name: string, value: string | undefined) => (value === undefined ? {} : { [name]: value })
	return {
		id: row.key,
		sequence: row.sequence,
		kind: row.kind,
		createdAt: row.createdAt.toISOString(),
		quantity: row.quantity,
		included: row.included,
		periodCredits: row.periodCredits,
		purchasedCredits: row.purchasedCredits,
		overage: row.overage,
		credits: row.credits,
		debt: row.debt,
		counted: row.sequence > 0,
		...optional('operation', row.operation),
		...optional('meter', row.meter),
		...optional('reason', row.reason),
		...optional('label', row.label),
		...optional('offer', row.offer),
		...optional('payment', row.payment),
		...optional('note', row.note),
	}
}

/** @description A subscription as members see it. */
function subscriptionView(record: SubscriptionRecord): NonNullable<SubscriptionResponse['subscription']> {
	const iso = (date: Date | undefined) => date?.toISOString() ?? null
	return {
		provider: record.provider,
		plan: record.plan,
		status: record.status,
		annual: record.annual,
		periodStart: iso(record.periodStart),
		periodEnd: iso(record.periodEnd),
		trialEnd: iso(record.trialEnd),
		cancelAt: iso(record.cancelAt),
		scheduledChange:
			record.scheduledChange === undefined
				? null
				: { plan: record.scheduledChange.plan, at: record.scheduledChange.at.toISOString() },
	}
}

const invalidPage = () => fail(400, 'INVALID_REQUEST', 'The cursor or limit is not valid.')

/** @description The history routes, with paths relative to the base path. */
export function historyEndpoints(input: BillingEndpointInput): Endpoint[] {
	return [
		{
			method: 'get',
			path: '/accounts/:id/ledger',
			handler: async (request) => {
				const access = await readableAccount(input, request)
				const page = pageOf(request)
				if ('refusal' in access || page === undefined) {
					return 'refusal' in access ? access.refusal : invalidPage()
				}
				// Backfilled rows sit at non-positive positions and never counted: members do not see them.
				const position: Where[] = [
					page.cursor === undefined ? { sequence: { exists: true } } : { sequence: { less_than: page.cursor } },
					...(access.staff ? [] : [{ sequence: { greater_than: 0 } }]),
				]
				// One row past the page tells whether another page follows.
				const found = await request.payload.find({
					collection: slugsOf(request.payload).ledger,
					depth: 0,
					limit: page.limit + 1,
					pagination: false,
					overrideAccess: true,
					sort: '-sequence',
					where: { and: [{ account: { equals: access.account } }, ...position] },
				})
				const rows = found.docs.slice(0, page.limit).map((document) => ledgerRow.parse(document))
				const last = rows.at(-1)
				const more = found.docs.length > page.limit && last !== undefined
				return Response.json({
					entries: rows.map(historyEntry),
					nextCursor: more ? String(last.sequence) : null,
				})
			},
		},
		{
			method: 'get',
			path: '/accounts/:id/payments',
			handler: async (request) => {
				const access = await readableAccount(input, request)
				const page = pageOf(request)
				if ('refusal' in access || page === undefined) {
					return 'refusal' in access ? access.refusal : invalidPage()
				}
				const number = Math.max(page.cursor ?? 1, 1)
				const found = await request.payload.find({
					collection: slugsOf(request.payload).payments,
					depth: 0,
					limit: page.limit,
					page: number,
					overrideAccess: true,
					sort: '-createdAt',
					where: { account: { equals: access.account } },
				})
				const payments = found.docs.map((document): PaymentSummary => {
					const row = paymentRow.parse(document)
					return {
						...row,
						refunded: row.refunded ?? 0,
						createdAt: row.createdAt.toISOString(),
						confirmedAt: row.confirmedAt?.toISOString() ?? null,
					}
				})
				return Response.json({
					payments,
					nextCursor: found.hasNextPage ? String(number + 1) : null,
				})
			},
		},
		{
			method: 'get',
			path: '/accounts/:id/subscription',
			handler: async (request) => {
				const access = await readableAccount(input, request)
				if ('refusal' in access) {
					return access.refusal
				}
				const record =
					(await subscriptionOf(request.payload, access.account)) ??
					(await subscriptionOf(request.payload, access.account, SUBSCRIPTION_STATUSES))
				return Response.json({
					subscription: record === undefined ? null : subscriptionView(record),
				} satisfies SubscriptionResponse)
			},
		},
	]
}
