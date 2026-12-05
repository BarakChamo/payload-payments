/**
 * @description The JSON transport both billing clients share: one call to a billing route, its
 * error body or response parsed, and every failure (refusal, outage, unreachable server, shape it
 * does not know) as a value with the HTTP status when there was one.
 */

import { err, ok, tryAsync } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { z } from 'zod'

import { billingErrorResponseSchema } from './http-commands.js'

/** @description How long a client waits for billing to answer by default: 15 seconds. */
export const DEFAULT_TIMEOUT_MS = 15_000

/** @description Why a billing call failed; `status` is absent when no response came. */
export interface CallFailure {
	readonly code: string
	readonly message: string
	readonly status?: number
	readonly required?: number | undefined
	readonly available?: number | undefined
}

/** @description One call: `GET` without a body, `POST` with one. */
export interface CallInput<T> {
	readonly url: string
	readonly schema: z.ZodType<T>
	readonly body?: unknown
	readonly headers?: Readonly<Record<string, string>>
	readonly init?: RequestInit
	/** @description Gives up after this many milliseconds; no timeout when absent. */
	readonly timeoutMs?: number | undefined
}

/** @description Whether a thrown value is the abort reason `AbortSignal.timeout` produces. */
const isTimeout = (error: unknown): boolean =>
	error instanceof Error && error.name === 'TimeoutError'

/** @description Calls a billing route over `fetcher`, parsing its answer with `schema`. */
export async function callBilling<T>(
	fetcher: typeof fetch,
	input: CallInput<T>,
): Promise<Result<T, CallFailure>> {
	const outcome = await tryAsync(
		async (): Promise<Result<T, CallFailure>> => {
			const posting = input.body !== undefined
			const signals = [
				...(input.init?.signal ? [input.init.signal] : []),
				...(input.timeoutMs === undefined ? [] : [AbortSignal.timeout(input.timeoutMs)]),
			]
			const response = await fetcher(input.url, {
				cache: 'no-store',
				...input.init,
				...(signals.length === 0 ? {} : { signal: AbortSignal.any(signals) }),
				method: posting ? 'POST' : 'GET',
				headers: { ...(posting ? { 'content-type': 'application/json' } : {}), ...input.headers },
				...(posting ? { body: JSON.stringify(input.body) } : {}),
			})
			const data: unknown = await response.json().catch(() => {
				// Not JSON: the response carries no readable body
			})
			if (!response.ok) {
				const reason = billingErrorResponseSchema.safeParse(data)
				return err({
					...(reason.success
						? reason.data.error
						: { code: 'UNAVAILABLE', message: 'Billing is unavailable.' }),
					status: response.status,
				})
			}
			const parsed = input.schema.safeParse(data)
			return parsed.success
				? ok(parsed.data)
				: err({
						code: 'INVALID_RESPONSE',
						message: 'Billing returned an incompatible response.',
						status: response.status,
					})
		},
		(error): CallFailure => ({
			code: 'UNAVAILABLE',
			message: isTimeout(error)
				? 'Billing did not answer in time.'
				: 'The billing service is unreachable.',
		}),
	)
	return outcome.ok ? outcome.value : err(outcome.error)
}

/** @description `?name=value` for the defined values, or `''`. */
export function queryOf(values: Readonly<Record<string, string | number | undefined>>): string {
	const pairs = Object.entries(values).flatMap(([name, value]) =>
		value === undefined ? [] : [`${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`],
	)
	return pairs.length === 0 ? '' : `?${pairs.join('&')}`
}
