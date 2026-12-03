/** @description Behavior tests for gateway HTTP: every failure becomes a gateway error. */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { gatewayFetch, resultCodeReader } from './fetch.js'

const schema = z.object({ status: z.boolean() })

/** @description A result as `ok`, or its code and the provider's own code. */
function described(
	result:
		| { readonly ok: true }
		| {
				readonly ok: false
				readonly error: { readonly code: string; readonly providerCode?: string | undefined }
		  },
) {
	if (result.ok) {
		return 'ok'
	}
	const { code, providerCode } = result.error
	return providerCode === undefined ? code : `${code}:${providerCode}`
}

/** @description A provider that never answers within a short timeout. */
const hanging = async () =>
	new Promise<Response>((_resolve, reject) => {
		setTimeout(() => {
			reject(new DOMException('The operation timed out.', 'TimeoutError'))
		}, 50)
	})

/** @description The code of a fetch that answers as given. */
async function codeFor(answer: () => Promise<Response>, timeoutMs?: number) {
	const result = await gatewayFetch({
		provider: 'fake',
		url: 'https://api.example/charge',
		schema,
		rejectionCode: (body) => z.object({ code: z.string() }).safeParse(body).data?.code,
		fetch: async () => answer(),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	})
	return described(result)
}

describe('gatewayFetch', () => {
	it('should map each kind of failure to a gateway error', async () => {
		// Given: a provider that fails in every way HTTP can
		const answers = [
			async () => {
				throw new TypeError('fetch failed')
			},
			async () => new Response('busy', { status: 503 }),
			async () => new Response('slow down', { status: 429 }),
			async () => new Response('<html>no</html>', { status: 400 }),
			async () => Response.json({ code: 'invalid_key' }, { status: 401 }),
			async () => Response.json({ unexpected: true }),
			async () => new Response('not json'),
			async () => Response.json({ status: true }),
		]
		// When: each is called
		const codes = await Promise.all(answers.map(async (answer) => codeFor(answer)))
		// Then: outages retry, refusals carry the provider's code, and odd bodies are invalid
		expect(codes).toStrictEqual([
			'PROVIDER_UNAVAILABLE',
			'PROVIDER_UNAVAILABLE',
			'PROVIDER_UNAVAILABLE',
			'PROVIDER_REJECTED:400',
			'PROVIDER_REJECTED:invalid_key',
			'INVALID_RESPONSE',
			'INVALID_RESPONSE',
			'ok',
		])
	})

	it('should give up on a provider that does not answer in time', async () => {
		// Given: a provider that never answers
		// When: it is called with a short timeout
		const code = await codeFor(hanging, 10)
		// Then: billing treats it as an outage
		expect(code).toBe('PROVIDER_UNAVAILABLE')
	})
})

describe('resultCodeReader', () => {
	it('should read a provider that reports failure inside an HTTP 200', () => {
		// Given: a provider whose bodies carry a result code
		const read = resultCodeReader({
			provider: 'opay',
			code: (body) => z.object({ code: z.string() }).safeParse(body).data?.code,
			ok: ['00000'],
			notFound: ['02006'],
		})
		// When: success, not-found and another failure arrive
		const results = [{ code: '00000' }, { code: '02006' }, { code: '02001' }].map((body) =>
			read(body),
		)
		// Then: each maps to its outcome, with the provider's code kept
		expect(results.map((result) => described(result))).toStrictEqual([
			'ok',
			'NOT_FOUND:02006',
			'PROVIDER_REJECTED:02001',
		])
	})
})
