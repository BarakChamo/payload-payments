/**
 * @description Shared fixtures for the typed-credit integration suites: a coin catalog with paid
 * and expiring bonus credits, offers and further currencies, the coin packs admins get as seeds,
 * and a harness over one boot of the plugin's test host per suite, with HTTP and ledger helpers.
 */

import { handleEndpoints } from 'payload'
import type { CollectionSlug, Payload, PayloadRequest } from 'payload'
import { vi } from 'vitest'
import { z } from 'zod'

import { testGateway } from '../gateway/testing/index.js'
import { providerSchema } from '../http.js'
import { defineBilling } from '../index.js'
import type { BillingCatalog, CreditPackInput } from '../index.js'
import { ledgerRow } from './entries.js'
import { DEFAULT_SLUGS } from './slugs.js'
import { testPayload, testUser } from './test-boot.js'

export { closeTestPayload, testPayload, testUser } from './test-boot.js'

/**
 * @description Coins: paid credits that never expire, bonus credits spent first and expiring in 30
 * days.
 */
export const catalog = defineBilling({
	accounts: ['personal'],
	id: 'coins',
	currency: 'usd',
	currencies: ['ngn', 'ghs'],
	conversion: { round: 'major' },
	creditTypes: {
		paid: { label: 'Coins', priority: 2 },
		bonus: { label: 'Bonus coins', priority: 1, expiresAfterDays: 30 },
	},
	bonusCreditType: 'bonus',
	integerCredits: true,
	reasons: { daily: 'Daily reward' },
	offers: { day: { label: 'All access for a day', plan: 'vip', durationDays: 1, credits: 50 } },
	features: { vip: 'Everything' },
	meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
	plans: {
		free: { label: 'Free', grants: { credits: 0 }, limits: {} },
		vip: { label: 'VIP', enrollment: 'invite', features: ['vip'], grants: {}, limits: {} },
	},
})

/** @description The packs each boot seeds: 100 coins with a 20-coin bonus, and a 500-coin chest. */
export const packs: readonly CreditPackInput[] = [
	{
		key: 'coins',
		label: '100 coins',
		price: 499,
		prices: { ngn: 750_000 },
		credits: 100,
		bonus: 20,
	},
	{ key: 'chest', label: '500 coins', price: 1999, credits: 500 },
]

export const origin = 'https://localhost'

const writeData = z.record(z.string(), z.unknown())

/**
 * @description Lands a competing write just before the first create in `collection` that `matches`
 * selects, so that create loses its unique key or ledger position to the competitor's row, as a
 * concurrent request would. Restore the returned spy afterwards.
 */
export function raceWrite(
	payload: Payload,
	collection: CollectionSlug,
	matches: (data: Readonly<Record<string, unknown>>) => boolean,
	competitor: () => Promise<unknown>,
) {
	const create = payload.create.bind(payload)
	let raced = false
	return vi.spyOn(payload, 'create').mockImplementation(async (options) => {
		if (!raced && options.collection === collection && matches(writeData.parse(options.data))) {
			raced = true
			await competitor()
		}
		return create(options)
	})
}
const WALLET_HOOK = '/billing/providers/wallet/webhook'

/** @description The harness's payment gateway: the test gateway, as a wallet taking NGN and GHS. */
const walletOptions = { provider: 'wallet', currencies: ['ngn', 'ghs'] } as const

const body = z.record(z.string(), z.unknown())
const nextExpiry = z.object({ at: z.string(), credits: z.number() })
const typeBalance = z.object({
	type: z.string(),
	credits: z.number(),
	nextExpiry: nextExpiry.nullable(),
})
const accountRow = z.object({
	id: z.string(),
	purchased: z.number(),
	debt: z.number(),
	balances: z.array(typeBalance),
})
const accountsBody = z.object({ accounts: z.array(accountRow), providers: z.array(providerSchema) })
const checkoutBody = z.object({ url: z.string() })
const grantBody = z.object({ expiresAt: z.string() })

/** @description The payment reference a test gateway checkout URL ends with. */
export function referenceOf(response: { readonly body: unknown }): string {
	const { url } = checkoutBody.parse(response.body)
	return z.string().min(1).parse(url.split('/').at(-1))
}

/** @description When the access an offer purchase bought ends, in epoch milliseconds. */
export function grantEnd(response: { readonly body: Record<string, unknown> }): number {
	return Date.parse(grantBody.parse(response.body['grant']).expiresAt)
}

const reservedDebit = z.object({
	ok: z.literal(true),
	value: z.object({ reservation: z.string() }),
})

/** @description The reservation a reserving debit names; fails the test when the debit was refused. */
export function reservationOfDebit(result: unknown): string {
	return reservedDebit.parse(result).value.reservation
}

/**
 * @description Whether a stand-in request has the payload and context billing reads of a host
 * request.
 */
const isHostRequest = (req: {
	readonly payload: Payload
	readonly context: object
}): req is typeof req & PayloadRequest =>
	typeof req.payload === 'object' && typeof req.context === 'object'

/**
 * @description A host request that carries what billing reads of one: the payload, a context and
 * the signed-in user. Payload builds the full request only from an incoming HTTP request.
 */
export function hostRequest(payload: Payload, user?: PayloadRequest['user']): PayloadRequest {
	const req = { payload, context: {}, user }
	if (!isHostRequest(req)) {
		throw new Error('A host request needs a payload and a context.')
	}
	return req
}

/** @description An account as billing reads it, from an id alone. */
export const accountOf = (id: string) => ({
	id,
	name: id,
	type: 'personal' as const,
})

/**
 * @description One in-memory Payload boot with the wallet gateway, GHS rates, the seed packs and a
 * staff member; `billing` replaces the coin catalog, such as one that also owns packs in code.
 */
export async function bootCredits(
	billing: BillingCatalog = catalog,
	extra: Pick<
		Parameters<typeof testPayload>[1] & object,
		'host' | 'charges' | 'fraudWarnings'
	> = {},
) {
	const wallet = testGateway(walletOptions)
	const payload = await testPayload(billing, {
		payments: [wallet.gateway],
		seedPacks: packs,
		...extra,
	})

	async function call(
		path: string,
		init: { body?: unknown; headers?: Record<string, string>; method?: string } = {},
	) {
		const request = new Request(`http://localhost/api${path}`, {
			...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
			headers: { 'content-type': 'application/json', host: 'localhost', ...init.headers },
			method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
		})
		const response = await handleEndpoints({ config: payload.config, request })
		const json: unknown = await response.json()
		return { status: response.status, body: body.parse(json) }
	}

	/** @description Posts a notice to the wallet's notice route as it arrived; answers its status. */
	async function notify(notice: { readonly headers: Headers; readonly body: string }) {
		const request = new Request(`http://localhost/api${WALLET_HOOK}`, {
			method: 'POST',
			headers: { host: 'localhost', ...Object.fromEntries(notice.headers) },
			body: notice.body,
		})
		const response = await handleEndpoints({ config: payload.config, request })
		return response.status
	}

	/** @description The wallet takes the money for a checkout and tells billing, signed. */
	async function payByWallet(reference: string, charged?: { amount: number; currency: string }) {
		wallet.pay(reference, charged)
		return notify(wallet.notice({ type: 'payment', reference }))
	}

	/** @description A pack the buyer paid for through the wallet; returns its payment reference. */
	async function walletPack(
		buyer: { readonly headers: Record<string, string>; readonly account: string },
		pack = 'coins',
	) {
		const started = await call('/billing/credit-packs/checkout', {
			headers: { ...buyer.headers, origin },
			body: { accountId: buyer.account, pack, currency: 'ngn' },
		})
		const reference = referenceOf(started)
		await payByWallet(reference)
		return reference
	}

	async function accounts(headers: Record<string, string>) {
		const response = await call('/billing/accounts', { headers })
		return accountsBody.parse(response.body)
	}

	async function signedIn(name: string, role: 'user' | 'admin' | 'service') {
		const created = await testUser(payload, name, role)
		return { userId: created.id, headers: created.headers }
	}

	/** @description A person with a personal account; `admin` also makes them staff. */
	async function person(name: string, admin = false) {
		const { userId, headers } = await signedIn(name, admin ? 'admin' : 'user')
		const snapshot = await accounts(headers)
		const account = z.string().parse(snapshot.accounts[0]?.id)
		const read = async () => accounts(headers)
		/** @description The person's account in the current snapshot. */
		const current = async () => {
			const latest = await read()
			return accountRow.parse(latest.accounts[0])
		}
		return { headers, userId, account, read, current }
	}

	const staff = await person('staff', true)
	const service = await signedIn('service', 'service')

	/** @description Staff record a paid pack; returns its payment reference. */
	async function recordPack(account: string, pack = 'coins') {
		const recorded = await call('/billing/payments', {
			headers: staff.headers,
			body: { accountId: account, pack, key: crypto.randomUUID(), providerRef: `bank-${account}` },
		})
		return z.string().parse(recorded.body['reference'])
	}

	async function spend(userId: string, credits: number, key: string) {
		return call('/billing/debit', {
			headers: service.headers,
			body: { userId, credits, label: 'Episode', key },
		})
	}

	/** @description Buys `count` one-credit items in sequence. */
	async function spendMany(userId: string, count: number) {
		for (let n = 0; n < count; n += 1) {
			await spend(userId, 1, `many:${userId}:${String(n)}`)
		}
	}

	async function rowsOf(account: string) {
		const found = await payload.find({
			collection: DEFAULT_SLUGS.ledger,
			depth: 0,
			limit: 0,
			pagination: false,
			overrideAccess: true,
			sort: 'sequence',
			where: { account: { equals: account } },
		})
		return found.docs.map((document) => ledgerRow.parse(document))
	}

	/** @description Each expiry write-off as `[lot index, credits]`. */
	async function expiriesOf(account: string) {
		const rows = await rowsOf(account)
		const draws = rows.filter((row) => row.kind === 'expiry').flatMap((row) => row.draws ?? [])
		return draws.map((draw) => [draw.lot.split('#').at(-1), draw.credits])
	}

	/** @description Makes the next access-grant writes fail until the returned spy is restored. */
	function failGrantWrites() {
		const create = payload.create.bind(payload)
		return vi.spyOn(payload, 'create').mockImplementation(async (options) => {
			if (options.collection === 'billing-access-grants') {
				throw new Error('grant storage unavailable')
			}
			return create(options)
		})
	}

	/** @description The staff member as a Payload user, to create rows through access control. */
	async function staffUser() {
		const user = await payload.findByID({
			collection: 'users',
			id: staff.userId,
			overrideAccess: true,
		})
		return { ...user, collection: 'users' as const }
	}

	return {
		payload,
		wallet,
		notify,
		payByWallet,
		walletPack,
		staff,
		service,
		call,
		person,
		recordPack,
		spend,
		spendMany,
		rowsOf,
		expiriesOf,
		failGrantWrites,
		staffUser,
	}
}

export type CreditsHarness = Awaited<ReturnType<typeof bootCredits>>
