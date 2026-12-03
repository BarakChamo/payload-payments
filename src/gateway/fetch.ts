/**
 * @description HTTP for gateway adapters: one bounded `fetch` that turns every failure into a
 * `GatewayError` and parses every answer with a schema, and a reader for providers that report
 * failure inside an HTTP 200. Neither error carries a key, a signature or a raw provider body.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { z } from 'zod'

import type { GatewayError } from './contract.js'
import { gatewayError } from './define.js'

const DEFAULT_TIMEOUT_MS = 15_000

/** @description A provider HTTP call. */
export interface GatewayRequest<T> {
	readonly provider: string
	readonly url: string
	readonly init?: RequestInit
	/** @description What a successful answer must look like. */
	readonly schema: z.ZodType<T>
	readonly timeoutMs?: number
	/** @description The provider's own code in a 4xx body, when it has one. */
	readonly rejectionCode?: (body: unknown) => string | undefined
	/** @description Injected for tests and recorded answers; the global `fetch` otherwise. */
	readonly fetch?: typeof fetch
}

const unavailable = (provider: string) =>
	gatewayError(provider, 'PROVIDER_UNAVAILABLE', `${provider} is unavailable. Try again shortly.`)

async function bodyOf(
	response: Response,
): Promise<{ readonly json: boolean; readonly value: unknown }> {
	try {
		const value: unknown = await response.json()
		return { json: true, value }
	} catch {
		return { json: false, value: undefined }
	}
}

/**
 * @description Calls a provider. Network failures, timeouts, 5xx and 429 are `PROVIDER_UNAVAILABLE`
 * (retry later); any other 4xx is `PROVIDER_REJECTED` with the provider's code when it gives one;
 * a 2xx that is not JSON or not the expected shape is `INVALID_RESPONSE`.
 */
export async function gatewayFetch<T>(
	request: GatewayRequest<T>,
): Promise<Result<T, GatewayError>> {
	const { provider } = request
	const call = request.fetch ?? fetch
	let response: Response
	try {
		response = await call(request.url, {
			...request.init,
			signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		})
	} catch {
		return err(unavailable(provider))
	}
	if (response.status >= 500 || response.status === 429) {
		return err(unavailable(provider))
	}
	const body = await bodyOf(response)
	if (response.status >= 400) {
		const code = body.json ? request.rejectionCode?.(body.value) : undefined
		return err(
			gatewayError(
				provider,
				'PROVIDER_REJECTED',
				`${provider} refused the request.`,
				code ?? String(response.status),
			),
		)
	}
	const parsed = body.json ? request.schema.safeParse(body.value) : undefined
	return parsed?.success === true
		? ok(parsed.data)
		: err(
				gatewayError(provider, 'INVALID_RESPONSE', `${provider} answered in an unexpected shape.`),
			)
}

/** @description How a provider that answers 200 for everything says what happened. */
export interface ResultCodes {
	readonly provider: string
	readonly code: (body: unknown) => string | undefined
	/** @description Codes that mean the call worked. */
	readonly ok: readonly string[]
	/** @description Codes that mean the thing asked about does not exist. */
	readonly notFound?: readonly string[]
}

/** @description Reads a provider's in-body result code into a `Result`. */
export function resultCodeReader(codes: ResultCodes) {
	return <T>(body: T): Result<T, GatewayError> => {
		const code = codes.code(body)
		if (code !== undefined && codes.ok.includes(code)) {
			return ok(body)
		}
		if (code !== undefined && codes.notFound?.includes(code) === true) {
			return err(
				gatewayError(codes.provider, 'NOT_FOUND', `${codes.provider} has no such payment.`, code),
			)
		}
		return err(
			gatewayError(
				codes.provider,
				'PROVIDER_REJECTED',
				`${codes.provider} refused the request.`,
				code,
			),
		)
	}
}
