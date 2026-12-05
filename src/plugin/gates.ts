/**
 * @description Billing gates for product code: Payload `Access` functions that admit the session's
 * payer when its plan or access grants carry a feature or plan, or its balance pays for units of a
 * meter (`requireFeature`, `requirePlan`, `requireMeter`), and `withBilling`, which wraps an
 * endpoint handler in gates and hands it the payer. The payer is the account the session selected,
 * or the caller's personal account. A request reads its payer, plan and balance once, on
 * `req.context`, however many gates ask.
 *
 * @example
 * 	access: { create: requireFeature(catalog, 'css_export') }
 * 	handler: withBilling(catalog, { meter: 'render' }, async (req, { account }) => ...)
 */

import { err } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { PayloadRequest } from 'payload'

import type { BillingCatalog } from '../index.js'
import { accountEntitlements } from './access-grants.js'
import { meterAvailability } from './account-reads.js'
import { resolvePayer } from './accounts.js'
import type { Account } from './accounts.js'
import { fail } from './endpoint-support.js'
import { balanceOf } from './ledger.js'
import { accountsOf, subscriptionsOf } from './ports.js'
import { subscriptionOf } from './subscription-records.js'
import { planOf } from './subscription.js'

/** @description What a gate asks of the payer: a feature, one of some plans, or units of a meter. */
export type BillingGate<
	M extends string = string,
	P extends string = string,
	F extends string = string,
> =
	| { readonly feature: F }
	| { readonly plan: readonly P[] }
	| { readonly meter: M; readonly quantity?: number | undefined }

/** @description Why a gate refused: no session, no payer, or what the payer lacks. */
export type GateRefusalCode =
	| 'UNAUTHENTICATED'
	| 'NO_ACCOUNT'
	| 'FEATURE_LOCKED'
	| 'PLAN_REQUIRED'
	| 'QUOTA_EXHAUSTED'
	| 'INSUFFICIENT_CREDITS'

/** @description A gate's refusal, as billing's error body carries it. */
export interface GateRefusal {
	readonly code: GateRefusalCode
	readonly message: string
}

/** @description The payer's plan and entitlements now. */
export interface AccountRead<L extends string = string, F extends string = string> {
	readonly plan: string
	readonly hasFeature: (key: F) => boolean
	readonly limit: (key: L) => number
	readonly grants: readonly { readonly plan: string; readonly expiresAt: string }[]
}

/** @description What `withBilling` hands its handler: the payer, and its plan read once. */
export interface BillingCall<L extends string = string, F extends string = string> {
	readonly account: Account
	readonly read: () => Promise<AccountRead<L, F>>
}

type Balance = Awaited<ReturnType<typeof balanceOf>>

/** @description One request's billing reads, shared by every gate it passes through. */
class GateReads {
	public payer: Promise<Result<Account, GateRefusal>> | undefined
	public readonly plans = new Map<string, Promise<AccountRead>>()
	public readonly balances = new Map<string, Promise<Balance>>()
	public readonly overage = new Map<string, Promise<boolean>>()
}

const READS_KEY = 'payloadPayments:gates'

const refusal = (code: GateRefusalCode, message: string): GateRefusal => ({ code, message })

const REFUSED_METER_CODES: ReadonlySet<string> = new Set([
	'FEATURE_LOCKED',
	'QUOTA_EXHAUSTED',
	'INSUFFICIENT_CREDITS',
])

/** @description Whether a meter availability code is one a gate refuses with as it is. */
const isMeterRefusal = (code: string): code is GateRefusalCode => REFUSED_METER_CODES.has(code)

/** @description The request's shared reads, made on first use. */
function readsOf(req: PayloadRequest): GateReads {
	const existing: unknown = req.context[READS_KEY]
	if (existing instanceof GateReads) {
		return existing
	}
	const reads = new GateReads()
	req.context[READS_KEY] = reads
	return reads
}

/** @description Reads `key` once per request: later asks share the first's promise. */
async function once<T>(
	cache: Map<string, Promise<T>>,
	key: string,
	load: () => Promise<T>,
): Promise<T> {
	const cached = cache.get(key)
	if (cached !== undefined) {
		return cached
	}
	const loaded = load()
	cache.set(key, loaded)
	return loaded
}

/** @description The account the session selected, or the caller's personal account. */
async function sessionPayer(
	catalog: BillingCatalog,
	req: PayloadRequest,
): Promise<Result<Account, GateRefusal>> {
	const { payload } = req
	const session = await accountsOf(payload).session(payload, req.headers)
	if (session === undefined) {
		return err(refusal('UNAUTHENTICATED', 'Sign in to continue.'))
	}
	const payer = await resolvePayer(payload, catalog, {
		user: session.user,
		accountId: session.activeAccountId ?? undefined,
	})
	return payer.ok ? payer : err(refusal('NO_ACCOUNT', payer.error.message))
}

/** @description The account's plan and entitlements, read once per request. */
async function planRead(catalog: BillingCatalog, req: PayloadRequest, account: string) {
	return once(readsOf(req).plans, account, async (): Promise<AccountRead> => {
		const now = new Date()
		const base = await planOf(req.payload, catalog, account, now, req)
		const access = await accountEntitlements(req.payload, catalog, account, base.plan, now, req)
		return {
			plan: base.plan,
			hasFeature: (key) => access.features[key] === true,
			limit: (key) => access.limits[key] ?? 0,
			grants: access.accessGrants,
		}
	})
}

/** @description Whether the account's live subscription bills overage, read once per request. */
async function billsOverage(req: PayloadRequest, account: string) {
	return once(readsOf(req).overage, account, async () => {
		const provider = subscriptionsOf(req.payload)
		if (provider?.reportUsage === undefined) {
			return false
		}
		const subscription = await subscriptionOf(req.payload, account)
		return subscription?.provider === provider.name
	})
}

/** @description Whether the account passes one gate, or why not. */
async function check(
	catalog: BillingCatalog,
	req: PayloadRequest,
	account: string,
	gate: BillingGate,
): Promise<GateRefusal | undefined> {
	if ('feature' in gate) {
		const read = await planRead(catalog, req, account)
		return read.hasFeature(gate.feature)
			? undefined
			: refusal('FEATURE_LOCKED', 'This feature requires a different plan.')
	}
	if ('plan' in gate) {
		const read = await planRead(catalog, req, account)
		const onPlan = [read.plan, ...read.grants.map((grant) => grant.plan)].some((plan) =>
			gate.plan.includes(plan),
		)
		return onPlan ? undefined : refusal('PLAN_REQUIRED', 'This requires a different plan.')
	}
	const [balance, overage] = await Promise.all([
		once(readsOf(req).balances, account, async () =>
			balanceOf(req.payload, catalog, account, new Date(), false),
		),
		billsOverage(req, account),
	])
	const available = meterAvailability(catalog, balance, gate.meter, gate.quantity ?? 1, overage)
	if (available.code === 'AVAILABLE') {
		return undefined
	}
	return isMeterRefusal(available.code)
		? refusal(available.code, available.message)
		: refusal('FEATURE_LOCKED', available.message)
}

/** @description The session's payer when it passes every gate in order, or the first refusal. */
async function admit(
	catalog: BillingCatalog,
	req: PayloadRequest,
	gates: readonly BillingGate[],
): Promise<Result<Account, GateRefusal>> {
	const reads = readsOf(req)
	reads.payer ??= sessionPayer(catalog, req)
	const payer = await reads.payer
	if (!payer.ok) {
		return payer
	}
	for (const gate of gates) {
		const refused = await check(catalog, req, payer.value.id, gate)
		if (refused !== undefined) {
			return err(refused)
		}
	}
	return payer
}

/** @description An access function admitting the session's payer when it passes `gate`. */
function accessFor(catalog: BillingCatalog, gate: BillingGate) {
	return async ({ req }: { readonly req: PayloadRequest }): Promise<boolean> => {
		const admitted = await admit(catalog, req, [gate])
		return admitted.ok
	}
}

/**
 * @description Payload access admitting the session's payer when its plan or grants carry
 * `feature`.
 */
export function requireFeature<F extends string>(
	catalog: BillingCatalog<string, string, string, F>,
	feature: F,
) {
	return accessFor(catalog, { feature })
}

/**
 * @description Payload access admitting the session's payer on one of `plans`, directly or by
 * grant.
 */
export function requirePlan<P extends string>(
	catalog: BillingCatalog<string, P>,
	plans: readonly P[],
) {
	return accessFor(catalog, { plan: plans })
}

/**
 * @description Payload access admitting the session's payer when it may use `quantity` units of
 * `meter` now: its plan unlocks the meter, today's limit has room, and its allowance, credits or
 * overage billing pay. It does not charge; the write that follows does.
 */
export function requireMeter<M extends string>(catalog: BillingCatalog<M>, meter: M, quantity = 1) {
	return accessFor(catalog, { meter, quantity })
}

/**
 * @description Wraps an endpoint handler in gates: an anonymous call gets 401 `UNAUTHENTICATED`, a
 * refused one 403 with the gate's code (`NO_ACCOUNT`, `FEATURE_LOCKED`, `PLAN_REQUIRED`,
 * `QUOTA_EXHAUSTED` or `INSUFFICIENT_CREDITS`) in billing's error body, and an admitted one runs
 * `handler` with the payer and its plan read.
 */
export function withBilling<M extends string, P extends string, L extends string, F extends string>(
	catalog: BillingCatalog<M, P, L, F>,
	gates: BillingGate<M, P, F> | readonly BillingGate<M, P, F>[],
	handler: (req: PayloadRequest, call: BillingCall<L, F>) => Response | Promise<Response>,
): (req: PayloadRequest) => Promise<Response> {
	const list: readonly BillingGate[] = Array.isArray(gates) ? gates : [gates]
	return async (req) => {
		const admitted = await admit(catalog, req, list)
		if (!admitted.ok) {
			const { code, message } = admitted.error
			return fail(code === 'UNAUTHENTICATED' ? 401 : 403, code, message)
		}
		const account = admitted.value
		return handler(req, { account, read: async () => planRead(catalog, req, account.id) })
	}
}
