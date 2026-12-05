/**
 * @description An account's billing history: `GET /accounts/:id/ledger`, `/payments` and
 * `/subscription`. Members of the account read their own; callers `access.read` allows (staff) read
 * any. Each answers the shape its `payload-payments/http` schema parses.
 */

import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'

import { HISTORY_PAGE } from '../http-history.js'
import type { SubscriptionResponse } from '../http-history.js'
import { membershipIn } from './accounts.js'
import { fail, signedIn } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { latestSubscription, ledgerPage, paymentsPage } from './history.js'
import { allows } from './ports.js'

const pageQuery = z.object({
	cursor: z.coerce.number().int().optional(),
	limit: z.coerce.number().int().positive().max(HISTORY_PAGE.max).default(HISTORY_PAGE.default),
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
				return Response.json(
					await ledgerPage(request.payload, input.catalog, access.account, {
						...page,
						staff: access.staff,
					}),
				)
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
				return Response.json(
					await paymentsPage(request.payload, access.account, {
						page: page.cursor ?? 1,
						limit: page.limit,
					}),
				)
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
				return Response.json({
					subscription: await latestSubscription(request.payload, access.account),
				} satisfies SubscriptionResponse)
			},
		},
	]
}
