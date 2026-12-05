/**
 * @description The billing client for a server holding the service account's key: it charges and
 * reserves for work, ends and extends reservations, and reads them, over the billing routes of a
 * Payload host at `baseUrl`. Its errors say whose problem a refusal is: the payer's (no credits, a
 * locked feature, today's limit, a key reused for another charge), or billing being unavailable
 * (anything else, an unknown meter included), which the caller retries or reports.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { z } from 'zod'

import { DEFAULT_TIMEOUT_MS, callBilling } from './client-transport.js'
import type { CallFailure } from './client-transport.js'
import { debitResponseSchema, reservationSchema } from './http-commands.js'
import type { DebitRequest, DebitResponse, ReservationResponse } from './http-commands.js'

/** @description Where the service client finds billing, and how it proves it is the service. */
export interface ServiceClientOptions {
	/** @description The Payload host's origin, such as `https://cms.example.com`. */
	readonly baseUrl: string
	/** @description The service account's key, sent as `header`'s value. */
	readonly apiKey: string
	/** @description The header the host reads the key from; `x-api-key` by default. */
	readonly header?: string
	/** @description The billing routes' path on the host; `/api/billing` by default. */
	readonly base?: string
	/**
	 * @description Milliseconds to wait for each call before it fails as unavailable; 15000 by
	 * default.
	 */
	readonly timeoutMs?: number
	readonly fetch?: typeof fetch
}

/**
 * @description Refusals that are the payer's situation, shown to them rather than retried: what the
 * account can afford or use, a reused key, and an account the user cannot bill to.
 */
export const PAYER_CODES = [
	'INSUFFICIENT_CREDITS',
	'FEATURE_LOCKED',
	'QUOTA_EXHAUSTED',
	'KEY_CONFLICT',
	'NOT_A_MEMBER',
	'NO_BILLING_ACCOUNT',
] as const

/** @description Why a service call failed: the payer's situation, or billing being unavailable. */
export type ServiceError =
	| (CallFailure & { readonly kind: 'payer'; readonly code: (typeof PAYER_CODES)[number] })
	| (CallFailure & { readonly kind: 'unavailable' })

const PAYER: ReadonlySet<string> = new Set(PAYER_CODES)

const isPayerCode = (code: string): code is (typeof PAYER_CODES)[number] => PAYER.has(code)

/** @description A call failure, told apart by whose it is. */
function classify(failure: CallFailure): ServiceError {
	return isPayerCode(failure.code)
		? { ...failure, kind: 'payer', code: failure.code }
		: { ...failure, kind: 'unavailable' }
}

/** @description `Omit` applied to each member of a union, so a metered or priced charge stays one. */
type OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** @description What the service charges, without the reservation flag its method sets. */
export type ServiceCharge = OmitEach<DebitRequest, 'reserve' | 'ttlMinutes' | 'onFailure'>

/** @description What the service reserves, with the reservation's own terms. */
export type ServiceReservation = OmitEach<DebitRequest, 'reserve'>

const route = (id: string, action?: string) =>
	`reservations/${encodeURIComponent(id)}${action === undefined ? '' : `/${action}`}`

/** @description A billing client for the service account at `options.baseUrl`. */
export function serviceBillingClient(options: ServiceClientOptions) {
	const root = `${options.baseUrl.replace(/\/$/u, '')}${(options.base ?? '/api/billing').replace(/\/$/u, '')}`
	const fetcher = options.fetch ?? (async (input, init) => fetch(input, init))
	const headers = { [options.header ?? 'x-api-key']: options.apiKey }
	async function call<T>(
		path: string,
		schema: z.ZodType<T>,
		body?: unknown,
	): Promise<Result<T, ServiceError>> {
		const result = await callBilling(fetcher, {
			url: `${root}/${path}`,
			schema,
			headers,
			timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			...(body === undefined ? {} : { body }),
		})
		return result.ok ? ok(result.value) : err(classify(result.error))
	}
	return {
		/** @description Charges for work at once; the key makes it happen once. */
		charge: async (charge: ServiceCharge): Promise<Result<DebitResponse, ServiceError>> =>
			call('debit', debitResponseSchema, { ...charge, reserve: false }),
		/** @description Holds the charge until the work ends; the response names the reservation. */
		reserve: async (charge: ServiceReservation): Promise<Result<DebitResponse, ServiceError>> =>
			call('debit', debitResponseSchema, { ...charge, reserve: true }),
		/** @description Keeps all of a reservation, or `quantity` units of a metered one. */
		capture: async (
			id: string,
			capture: { readonly quantity?: number } = {},
		): Promise<Result<ReservationResponse, ServiceError>> =>
			call(route(id, 'capture'), reservationSchema, capture),
		/** @description Refunds a reservation, whatever its failure policy. */
		release: async (id: string): Promise<Result<ReservationResponse, ServiceError>> =>
			call(route(id, 'release'), reservationSchema, {}),
		/** @description Ends a reservation under its failure policy, as its work failed. */
		fail: async (id: string): Promise<Result<ReservationResponse, ServiceError>> =>
			call(route(id, 'fail'), reservationSchema, {}),
		/** @description Moves a held reservation's expiry to `ttlMinutes` from now. */
		extend: async (
			id: string,
			ttlMinutes: number,
		): Promise<Result<ReservationResponse, ServiceError>> =>
			call(route(id, 'extend'), reservationSchema, { ttlMinutes }),
		/** @description A reservation now; one that lapsed has met its failure policy. */
		reservation: async (id: string): Promise<Result<ReservationResponse, ServiceError>> =>
			call(route(id), reservationSchema),
	}
}

export type ServiceBillingClient = ReturnType<typeof serviceBillingClient>

/** @description Incoming headers a forwarded billing call carries: the session and its origin. */
const FORWARDED = ['cookie', 'authorization', 'origin'] as const

/**
 * @description A fetch for server-side calls made on behalf of an incoming request, such as
 * `getAccounts` while rendering a Next.js page: it carries the request's session cookie,
 * authorization and origin, and leaves redirects to the app.
 */
export function forwardingFetch(
	incoming: Headers,
	base: typeof fetch = async (input, init) => fetch(input, init),
): typeof fetch {
	return async (input, init) => {
		const headers = new Headers(init?.headers)
		for (const name of FORWARDED) {
			const value = incoming.get(name)
			if (value !== null && !headers.has(name)) {
				headers.set(name, value)
			}
		}
		return base(input, { ...init, headers, redirect: 'manual' })
	}
}
