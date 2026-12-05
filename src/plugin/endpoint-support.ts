/**
 * @description What every billing endpoint shares: the runtime they are built from, error
 * responses, request bodies, the signed-in caller and the account a manager acts for, the origins a
 * browser may call from, and the key prefixes the runtime reserves.
 */

import { addDataAndFileToRequest } from 'payload'
import type { PayloadRequest } from 'payload'

import type { PaymentGateway } from '../gateway/index.js'
import type { BillingCatalog } from '../index.js'
import { canManage, membershipsOf } from './accounts.js'
import type { FraudWarnings } from './payment-reviews.js'
import { allows } from './ports.js'
import type { BillingAccess, BillingRule } from './ports.js'
import type { RateSource } from './rates.js'
import type { SubscriptionProvider } from './subscription-provider.js'

/** @description How a host schedules reconcile runs. */
export interface ReconcileOptions {
	/** @description The bearer secret the scheduler sends, such as Vercel's `CRON_SECRET`. */
	readonly secret: string
	/** @description Payments settled per run; 25 by default. */
	readonly batch?: number | undefined
}

/** @description What the endpoints need from the billing runtime. */
export interface BillingEndpointInput {
	readonly catalog: BillingCatalog
	/** @description Which callers are staff, admins or the service account. */
	readonly access: BillingAccess
	/** @description Where the endpoints are mounted, such as `/billing`. */
	readonly basePath: string
	/** @description Hosts a Checkout return URL may point at, `*` wildcards allowed. */
	readonly hosts: readonly string[]
	/** @description Bills subscriptions; absent, every account is on the free plan. */
	readonly subscriptions: SubscriptionProvider | undefined
	/** @description Every credit-pack payment gateway. */
	readonly gateways: readonly PaymentGateway[]
	/** @description Reconcile runs, when a scheduler calls them with this secret. */
	readonly reconcile?: ReconcileOptions | undefined
	/** @description Rates for catalogs that convert prices; absent, only explicit prices sell. */
	readonly rates?: RateSource | undefined
	/** @description What a provider's early fraud warning does to its payment; `log` by default. */
	readonly fraudWarnings?: FraudWarnings | undefined
}

export const fail = (status: number, code: string, message: string) =>
	Response.json({ error: { code, message } }, { status })

/** @description Key prefixes the runtime writes; a caller's key may not claim them. */
export const RESERVED_KEYS =
	/^(?:hold|outcome|stripe|offer|payment|reverse|dispute|review|expire):/u

export async function bodyOf(request: PayloadRequest): Promise<unknown> {
	await addDataAndFileToRequest(request)
	return request.data
}

export const signedIn = (request: PayloadRequest) =>
	request.user === null
		? undefined
		: { id: String(request.user.id), name: String(Reflect.get(request.user, 'name') ?? '') }

/**
 * @description The application origin a purchase came from, or `undefined` when the request did not
 * come from one of the configured hosts over HTTPS. Plain HTTP passes only for loopback `localhost`
 * names, which browsers treat as secure and nothing off the machine can reach, so a local stack
 * running without TLS can buy as it can sign in.
 */
export function allowedOrigin(origin: string | null, hosts: readonly string[]): string | undefined {
	if (origin === null || !URL.canParse(origin)) {
		return undefined
	}
	const { host, protocol } = new URL(origin)
	const allowed = hosts.some((pattern) =>
		new RegExp(`^${pattern.replaceAll('.', String.raw`\.`).replaceAll('*', '[^/]*')}$`, 'u').test(
			host,
		),
	)
	const { hostname } = new URL(origin)
	const loopback = hostname === 'localhost' || hostname.endsWith('.localhost')
	const secure = protocol === 'https:' || (protocol === 'http:' && loopback)
	return allowed && secure ? `${protocol}//${host}` : undefined
}

/**
 * @description Refuses a staff or service request its rule does not allow, or one a browser sent on
 * its own: cookies and no `Authorization` header, from an origin outside the hosts. Only a session
 * cookie rides along on a cross-site form or script; a caller that authenticates by header, or
 * sends no cookies, is not a browser acting on someone's session.
 *
 * @returns The refusal to answer with, or `undefined` to go on.
 */
export async function privilegedRefusal(
	input: BillingEndpointInput,
	request: PayloadRequest,
	rule: BillingRule,
	forbidden: string,
): Promise<Response | undefined> {
	if (!(await allows(rule, request))) {
		return fail(403, 'FORBIDDEN', forbidden)
	}
	const { headers } = request
	const ambient = headers.has('cookie') && !headers.has('authorization')
	if (ambient && allowedOrigin(headers.get('origin'), input.hosts) === undefined) {
		return fail(400, 'INVALID_REQUEST', 'Send this request from the application.')
	}
	return undefined
}

/** @description The account a signed-in manager is acting for, or the response refusing them. */
export async function managedAccount(
	input: BillingEndpointInput,
	request: PayloadRequest,
	accountId: string,
	verb: string,
) {
	const user = signedIn(request)
	if (user === undefined) {
		return { refusal: fail(401, 'UNAUTHENTICATED', `Sign in to ${verb}.`) }
	}
	const origin = allowedOrigin(request.headers.get('origin'), input.hosts)
	if (origin === undefined) {
		return {
			refusal: fail(
				400,
				'INVALID_REQUEST',
				`${verb[0]?.toUpperCase() ?? ''}${verb.slice(1)} from the application.`,
			),
		}
	}
	if (!(await canManage(request.payload, user.id, accountId))) {
		return { refusal: fail(403, 'FORBIDDEN', 'Only the account’s owners and admins can do that.') }
	}
	const memberships = await membershipsOf(request.payload, input.catalog, user)
	const account = memberships.find((membership) => membership.id === accountId)
	if (account === undefined) {
		return { refusal: fail(403, 'FORBIDDEN', 'That account is not billed in this application.') }
	}
	return { account, origin }
}
