/**
 * @description Behavior tests for the server-side billing clients over a fake transport: the
 * service client's calls, headers and error split, the browser client's reservation and history
 * reads, and the fetch that forwards a request's session.
 */

import { describe, expect, it } from 'vitest'

import { defineBilling } from './catalog.js'
import { createBillingClient, forwardingFetch, serviceBillingClient } from './client.js'

interface Sent {
	readonly url: string
	readonly method: string
	readonly headers: Headers
	readonly body: unknown
}

/** @description The URL a fetch was asked for. */
function urlOf(input: Parameters<typeof fetch>[0]): string {
	if (typeof input === 'string') {
		return input
	}
	return input instanceof URL ? input.href : input.url
}

/** @description The kind and code of a refused charge, or nothing for one that went through. */
const failureOf = (
	result: Awaited<ReturnType<ReturnType<typeof serviceBillingClient>['charge']>>,
) => (result.ok ? undefined : [result.error.kind, result.error.code])

/** @description A fetch that answers each call with the next response and records what was sent. */
function fakeFetch(responses: readonly { status: number; body: unknown }[]) {
	const sent: Sent[] = []
	let next = 0
	const fetcher: typeof fetch = async (input, init) => {
		const answer = responses[next] ?? { status: 500, body: {} }
		next += 1
		sent.push({
			url: urlOf(input),
			method: init?.method ?? 'GET',
			headers: new Headers(init?.headers),
			body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
		})
		return Response.json(answer.body, { status: answer.status })
	}
	return { fetcher, sent }
}

/** @description A fetch that never answers until its signal aborts, then rejects with the reason. */
const hangingFetch: typeof fetch = async (_input, init) =>
	new Promise((_resolve, reject) => {
		init?.signal?.addEventListener('abort', () => {
			// oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the abort reason is a DOMException
			reject(init.signal?.reason)
		})
	})

const failing: typeof fetch = async () => {
	throw new TypeError('network down')
}

const reservation = {
	id: 'hold:1',
	account: '7',
	operation: 'render:1',
	meter: 'render',
	quantity: 4,
	credits: 4,
	status: 'captured',
	capturedQuantity: 1,
	expiresAt: '2026-12-05T10:20:00.000Z',
	onFailure: 'release',
	released: false,
}
const debited = {
	account: { id: '7', type: 'personal' },
	allocation: { included: 0, overage: 0, periodCredits: 0, purchasedCredits: 4 },
	replayed: false,
	reservation: 'hold:1',
}
const service = (fetcher: typeof fetch) =>
	serviceBillingClient({ baseUrl: 'https://cms.example.com/', apiKey: 'secret', fetch: fetcher })

describe('serviceBillingClient', () => {
	it('should reserve under the service key at the billing routes', async () => {
		// Given: a billing server that reserves
		const { fetcher, sent } = fakeFetch([{ status: 200, body: debited }])
		// When: the service reserves four renders for 20 minutes
		const result = await service(fetcher).reserve({
			userId: 7,
			key: 'render:1',
			meter: 'render',
			quantity: 4,
			ttlMinutes: 20,
		})
		// Then: it posted a reserving debit with the key header, and answers the reservation
		expect(result).toStrictEqual({ ok: true, value: debited })
		expect(sent[0]).toMatchObject({
			url: 'https://cms.example.com/api/billing/debit',
			method: 'POST',
			body: {
				userId: 7,
				key: 'render:1',
				meter: 'render',
				quantity: 4,
				ttlMinutes: 20,
				reserve: true,
			},
		})
		expect(sent[0]?.headers.get('x-api-key')).toBe('secret')
	})

	it('should capture part of a reservation and read it back', async () => {
		// Given: a server that captures, then reads
		const { fetcher, sent } = fakeFetch([
			{ status: 200, body: reservation },
			{ status: 200, body: reservation },
		])
		const client = service(fetcher)
		// When: the service captures one render, then reads the reservation
		const captured = await client.capture('hold:1', { quantity: 1 })
		const read = await client.reservation('hold:1')
		// Then: both answer the captured reservation, from its routes
		expect([captured.ok, read.ok]).toStrictEqual([true, true])
		expect(sent.map((call) => [call.method, call.url, call.body])).toStrictEqual([
			[
				'POST',
				'https://cms.example.com/api/billing/reservations/hold%3A1/capture',
				{ quantity: 1 },
			],
			['GET', 'https://cms.example.com/api/billing/reservations/hold%3A1', undefined],
		])
	})

	it('should count an account the payer cannot bill to as the payer’s situation', async () => {
		// Given: refusals because the selected account is not the payer's, and because there is none
		const { fetcher } = fakeFetch([
			{ status: 403, body: { error: { code: 'NOT_A_MEMBER', message: 'Not yours.' } } },
			{ status: 404, body: { error: { code: 'NO_BILLING_ACCOUNT', message: 'No account.' } } },
		])
		const client = service(fetcher)
		const charge = { userId: 7, accountId: 9, key: 'k', meter: 'render', quantity: 1 }
		// When: the service charges twice
		const results = [await client.charge(charge), await client.charge(charge)]
		// Then: both are the payer's to fix, not billing being unavailable
		expect(results.map((result) => failureOf(result))).toStrictEqual([
			['payer', 'NOT_A_MEMBER'],
			['payer', 'NO_BILLING_ACCOUNT'],
		])
	})

	it('should tell the payer’s situation from billing being unavailable', async () => {
		// Given: a refusal for credits, an unknown meter, an outage and an unreachable server
		const { fetcher } = fakeFetch([
			{
				status: 402,
				body: {
					error: { code: 'INSUFFICIENT_CREDITS', message: 'No.', required: 4, available: 1 },
				},
			},
			{ status: 400, body: { error: { code: 'UNKNOWN_METER', message: 'No meter.' } } },
			{ status: 503, body: { error: { code: 'BILLING_BUSY', message: 'Busy.' } } },
		])
		const client = service(fetcher)
		const charge = { userId: 7, key: 'k', meter: 'render', quantity: 4 }
		const unreachable = serviceBillingClient({
			baseUrl: 'https://cms.example.com',
			apiKey: 'secret',
			fetch: async () => {
				throw new Error('down')
			},
		})
		// When: the service charges four times
		const results = [
			await client.charge(charge),
			await client.charge(charge),
			await client.charge(charge),
			await unreachable.charge(charge),
		]
		// Then: only the credits refusal is the payer's; the rest are billing being unavailable
		expect(results.map((result) => failureOf(result))).toStrictEqual([
			['payer', 'INSUFFICIENT_CREDITS'],
			['unavailable', 'UNKNOWN_METER'],
			['unavailable', 'BILLING_BUSY'],
			['unavailable', 'UNAVAILABLE'],
		])
		expect(results[0]).toMatchObject({ error: { required: 4, available: 1, status: 402 } })
	})

	it('should send the key in the header the host reads, and under its own base', async () => {
		// Given: a host reading `authorization` and serving billing under /cms/api/billing
		const { fetcher, sent } = fakeFetch([{ status: 200, body: reservation }])
		const client = serviceBillingClient({
			baseUrl: 'https://cms.example.com',
			apiKey: 'users API-Key secret',
			header: 'authorization',
			base: '/cms/api/billing',
			fetch: fetcher,
		})
		// When: it fails a reservation
		await client.fail('hold:1')
		// Then: the key went in that header, to that base
		expect([sent[0]?.url, sent[0]?.headers.get('authorization')]).toStrictEqual([
			'https://cms.example.com/cms/api/billing/reservations/hold%3A1/fail',
			'users API-Key secret',
		])
	})
})

describe('billing timeouts', () => {
	it('should report a service call that outlasts timeoutMs as unavailable, with the timeout message', async () => {
		// Given: a service client over a fetch that never answers, with a 20 ms timeout
		const billing = serviceBillingClient({
			baseUrl: 'https://cms.example.com',
			apiKey: 'secret',
			fetch: hangingFetch,
			timeoutMs: 20,
		})
		// When: it reads a reservation
		const result = await billing.reservation('hold:1')
		// Then: it fails as unavailable, saying billing did not answer in time
		expect(result).toStrictEqual({
			ok: false,
			error: {
				kind: 'unavailable',
				code: 'UNAVAILABLE',
				message: 'Billing did not answer in time.',
			},
		})
	})

	it('should keep the unreachable message for other network failures', async () => {
		// Given: a fetch that rejects at once
		// When: the service client calls it
		const result = await service(failing).reservation('hold:1')
		// Then: the message is the unreachable one
		expect(result).toMatchObject({
			ok: false,
			error: { kind: 'unavailable', message: 'The billing service is unreachable.' },
		})
	})

	it('should pass a signal to fetch, with a default timeout that lets prompt answers through', async () => {
		// Given: a fetch that records its signal and answers
		let signal: AbortSignal | null | undefined
		const fetcher: typeof fetch = async (_input, init) => {
			signal = init?.signal
			return Response.json(reservation)
		}
		// When: the service client reads a reservation without setting a timeout
		const result = await service(fetcher).reservation('hold:1')
		// Then: it succeeded and the call carried a live signal
		expect(result.ok).toBe(true)
		expect(signal?.aborted).toBe(false)
	})

	it('should fail a browser client call that outlasts timeoutMs as UNAVAILABLE', async () => {
		// Given: a browser client over a fetch that never answers, with a 20 ms timeout
		const client = createBillingClient(
			defineBilling({
				accounts: ['personal'],
				currency: 'usd',
				id: 'client',
				meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
				plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
			}),
			hangingFetch,
			{ timeoutMs: 20 },
		)
		// When: it reads a reservation
		const result = await client.reservation('hold:1')
		// Then: it fails with the timeout message
		expect(result).toStrictEqual({
			ok: false,
			error: { code: 'UNAVAILABLE', message: 'Billing did not answer in time.' },
		})
	})
})

describe('createBillingClient', () => {
	const catalog = defineBilling({
		accounts: ['personal'],
		currency: 'usd',
		id: 'client',
		meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
		plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
	})

	it('should read a reservation with its status and the released flag', async () => {
		// Given: a server answering a reservation
		const { fetcher } = fakeFetch([{ status: 200, body: reservation }])
		// When: the client reads it
		const read = await createBillingClient(catalog, fetcher).reservation('hold:1')
		// Then: it has both the status and the released flag
		expect(read).toMatchObject({ ok: true, value: { status: 'captured', released: false } })
	})

	it('should read an account’s ledger a page at a time', async () => {
		// Given: a server answering a ledger page
		const { fetcher, sent } = fakeFetch([{ status: 200, body: { entries: [], nextCursor: null } }])
		// When: the client asks for 20 rows after position 40
		const page = await createBillingClient(catalog, fetcher).ledger('7', {
			cursor: '40',
			limit: 20,
		})
		// Then: it asked with both and parsed the page
		expect(page).toStrictEqual({ ok: true, value: { entries: [], nextCursor: null } })
		expect(sent[0]?.url).toBe('/api/billing/accounts/7/ledger?cursor=40&limit=20')
	})
})

describe('forwardingFetch', () => {
	it('should forward the incoming session and origin, and not follow redirects', async () => {
		// Given: an incoming request with a session cookie, an origin and other headers
		const incoming = new Headers({
			cookie: 'session=1',
			origin: 'https://app.example.com',
			'user-agent': 'x',
		})
		let seen: RequestInit | undefined
		const base: typeof fetch = async (_input, init) => {
			seen = init
			return Response.json({})
		}
		// When: a call goes through the forwarding fetch
		await forwardingFetch(incoming, base)('https://cms.example.com/api/billing/accounts', {
			headers: { 'content-type': 'application/json' },
		})
		// Then: the cookie and origin go along, other incoming headers do not, and redirects stay manual
		const headers = new Headers(seen?.headers)
		expect([
			headers.get('cookie'),
			headers.get('origin'),
			headers.get('user-agent'),
			seen?.redirect,
		]).toStrictEqual(['session=1', 'https://app.example.com', null, 'manual'])
		expect(headers.get('content-type')).toBe('application/json')
	})
})
