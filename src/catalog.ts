/**
 * @description The billing catalog a product declares: who can be billed, what is metered and what
 * a unit costs in credits, the plans with their periodic grants and limits, the credit types packs
 * issue, and any packs product code owns. The catalog is code, so an invalid one (code packs
 * included) is a programmer error caught when the module loads. Admins manage further packs as
 * data, checked by the same rules (`packs.ts`).
 */

import { invariant } from '@tenets/invariant'
import { z } from 'zod'

import {
	ACCOUNT_TYPES,
	CREDITS,
	DEFAULT_QUOTE_MINUTES,
	KEY_PATTERN,
	keysOf,
} from './catalog-types.js'
import type { AccountType, BillingCatalog, CatalogInput } from './catalog-types.js'
import { BUILT_IN_REASONS, DEFAULT_CREDIT_TYPE, creditProblems, defaultTypeOf } from './credits.js'
import { currencyCode } from './money.js'
import { parseCreditPack } from './packs.js'

export { ACCOUNT_TYPES, CREDITS } from './catalog-types.js'
export type {
	AccountType,
	BillingCatalog,
	CatalogInput,
	CodeCreditPackInput,
	ConversionInput,
	CreditPack,
	CreditTypeInput,
	MeterInput,
	OfferInput,
	PlanInput,
	ReversalPolicy,
	ReversalsInput,
} from './catalog-types.js'
export { BUILT_IN_REASONS, DEFAULT_CREDIT_TYPE, roundCredits } from './credits.js'

const amount = z.number().nonnegative()
const label = z.string().min(1)
const keyName = z.string().regex(KEY_PATTERN, 'keys are lower snake case')
const accounts = z.array(z.enum(ACCOUNT_TYPES)).min(1)

const creditTypeSchema = z.object({
	label,
	priority: z.int(),
	expiresAfterDays: z.int().positive().optional(),
})
const offerSchema = z.object({
	label,
	plan: keyName,
	durationDays: z.int().positive(),
	credits: amount.positive(),
})
const policy = z.enum(['absorb', 'debt'])
const overageSchema = z.object({ unitAmount: amount.positive() })
const onFailure = z.union([
	z.enum(['release', 'capture']),
	z.object({ capture: z.int().nonnegative() }),
])
const reservationTermsSchema = z
	.object({
		ttlMinutes: z.int().positive().optional(),
		maxTtlMinutes: z.int().positive().optional(),
		onFailure: onFailure.optional(),
	})
	.refine(
		(terms) => (terms.ttlMinutes ?? 0) <= (terms.maxTtlMinutes ?? Number.POSITIVE_INFINITY),
		'A meter reservation’s ttlMinutes cannot exceed its maxTtlMinutes.',
	)
const meterSchema = z.object({
	requiresFeature: keyName.optional(),
	gated: z.boolean().optional(),
	credits: amount,
	label,
	overage: overageSchema.optional(),
	reservation: reservationTermsSchema.optional(),
	unit: label,
})
const priceSchema = z.object({ annual: z.int().positive().optional(), monthly: z.int().positive() })
const actionGrant = z.object({ dailyLimit: z.int().positive().optional() })
const planSchema = z.object({
	enrollment: z.enum(['self_serve', 'invite']).optional(),
	features: z.array(keyName).optional(),
	actions: z.record(keyName, actionGrant).optional(),
	accounts: accounts.optional(),
	grants: z.record(z.string(), amount),
	label,
	limits: z.record(z.string(), amount),
	price: priceSchema.optional(),
	trialDays: z.int().positive().optional(),
})

const targetTiming = z.record(keyName, z.enum(['immediate', 'renewal', 'blocked']))
const shapeSchema = z.object({
	defaultPlan: keyName.optional(),
	features: z.record(keyName, label).optional(),
	transitions: z.record(keyName, targetTiming).optional(),
	accounts,
	currency: currencyCode,
	currencies: z.array(currencyCode).optional(),
	conversion: z.object({ round: z.enum(['minor', 'major']) }).optional(),
	// Stripe Checkout sessions last at least 30 minutes and at most 24 hours.
	quoteMinutes: z.int().min(30).max(1440).optional(),
	creditTypes: z.record(keyName, creditTypeSchema).optional(),
	defaultCreditType: keyName.optional(),
	bonusCreditType: keyName.optional(),
	integerCredits: z.boolean().optional(),
	reasons: z.record(keyName, label).optional(),
	offers: z.record(keyName, offerSchema).optional(),
	reversals: z
		.object({
			refund: policy.optional(),
			chargeback: policy.optional(),
			revokeAccess: z.boolean().optional(),
		})
		.optional(),
	id: z.string().regex(KEY_PATTERN, 'id is lower snake case'),
	meters: z.record(keyName, meterSchema),
	plans: z.record(keyName, planSchema),
})

/** @description A catalog as its shape schema parses it, before cross-field rules. */
export type CatalogShape = z.infer<typeof shapeSchema>

/** @description One plan's cross-field problems. */
function planProblems(
	key: string,
	plan: CatalogShape['plans'][string],
	context: {
		readonly pools: ReadonlySet<string>
		readonly limits: string
		readonly accounts: readonly string[]
	},
): readonly string[] {
	const unknownPools = Object.keys(plan.grants).filter((name) => !context.pools.has(name))
	const foreign = (plan.accounts ?? []).filter((type) => !context.accounts.includes(type))
	const sameLimits = JSON.stringify(Object.keys(plan.limits).toSorted()) === context.limits
	const poolProblems = unknownPools.map((pool) => `plan ${key} grants unknown pool ${pool}`)
	const accountProblems = foreign.map((type) => `plan ${key} offers ${type} accounts`)
	const limitProblems = sameLimits ? [] : [`plan ${key} must define the same limits`]
	const unknownActions = Object.keys(plan.actions ?? {}).filter(
		(name) => !context.pools.has(name) || name === CREDITS,
	)
	return [
		...poolProblems,
		...limitProblems,
		...accountProblems,
		...unknownActions.map((name) => `plan ${key} grants unknown action ${name}`),
	]
}

/** @description Cross-field rules the shape cannot express; each problem is one message. */
function catalogProblems(catalog: CatalogShape): readonly string[] {
	const plans = Object.entries(catalog.plans)
	const firstLimits = plans[0]?.[1].limits ?? {}
	const context = {
		accounts: catalog.accounts,
		limits: JSON.stringify(Object.keys(firstLimits).toSorted()),
		pools: new Set([CREDITS, ...Object.keys(catalog.meters)]),
	}
	const freePlans = plans.filter(
		([, plan]) => plan.price === undefined && plan.enrollment !== 'invite',
	)
	const free = freePlans[0]?.[0]
	const referenced = [
		...plans.flatMap(([, plan]) => plan.features ?? []),
		...Object.values(catalog.meters).flatMap((meter) => meter.requiresFeature ?? []),
	]
	const invalidTransitions = Object.entries(catalog.transitions ?? {}).flatMap(
		([source, targets]) =>
			Object.entries(targets)
				.filter(
					([target, timing]) =>
						!Object.hasOwn(catalog.plans, source) ||
						!Object.hasOwn(catalog.plans, target) ||
						source === target ||
						(target === free && timing !== 'renewal') ||
						(source === free && timing === 'renewal'),
				)
				.map(([target]) => `invalid transition ${source} to ${target}`),
	)

	return [
		...referenced
			.filter((key) => !Object.hasOwn(catalog.features ?? {}, key))
			.map((key) => `unknown feature ${key}`),
		...invalidTransitions,
		...(catalog.defaultPlan !== undefined && catalog.defaultPlan !== free
			? ['default plan must be a self-serve plan without a price']
			: []),
		...(freePlans.length === 1 ? [] : ['define exactly one plan without a price']),
		...plans.flatMap(([key, plan]) => planProblems(key, plan, context)),
		...creditProblems(catalog),
	]
}

/**
 * @description Parses a product's catalog and types it by its own keys.
 *
 * @example
 * 	export const billing = defineBilling({
 * 		id: 'acme',
 * 		currency: 'usd',
 * 		accounts: ['personal'],
 * 		meters: { render: { label: 'Renders', unit: 'video', credits: 5 } },
 * 		plans: { free: { label: 'Free', grants: { credits: 50 }, limits: { projects: 20 } } },
 * 	})
 *
 * @throws { InvariantError } When the catalog is invalid; the message lists every problem.
 */
export function defineBilling<
	const M extends string,
	const P extends string,
	const L extends string,
	F extends string = string,
>(input: CatalogInput<M, P, L, F>): BillingCatalog<M, P, L, F> {
	const parsed = shapeSchema.safeParse(input)
	const problems = parsed.success
		? catalogProblems(parsed.data)
		: parsed.error.issues.map((issue) =>
				issue.path.length === 0 ? issue.message : `${issue.path.join('.')}: ${issue.message}`,
			)
	invariant(problems.length === 0, `Invalid billing catalog: ${problems.join('; ')}`)
	const freePlan =
		input.defaultPlan ??
		keysOf(input.plans).find(
			(key) => input.plans[key].price === undefined && input.plans[key].enrollment !== 'invite',
		)
	invariant(freePlan !== undefined, 'A parsed catalog has one free plan.')
	invariant(parsed.success, 'A catalog without problems parsed.')
	const defaultCreditType = defaultTypeOf(parsed.data)
	invariant(defaultCreditType !== undefined, 'A parsed catalog has a default credit type.')
	const catalog = {
		...input,
		freePlan,
		creditTypes: input.creditTypes ?? {
			[DEFAULT_CREDIT_TYPE]: { label: 'Credits', priority: 0 },
		},
		defaultCreditType,
		// The parsed codes: any case in, lower case stored.
		currency: parsed.data.currency,
		currencies: [...new Set([parsed.data.currency, ...(parsed.data.currencies ?? [])])],
		offers: input.offers ?? {},
		quoteMinutes: input.quoteMinutes ?? DEFAULT_QUOTE_MINUTES,
		reasons: { ...BUILT_IN_REASONS, ...input.reasons },
		reversals: {
			refund: input.reversals?.refund ?? 'absorb',
			chargeback: input.reversals?.chargeback ?? 'debt',
			revokeAccess: input.reversals?.revokeAccess ?? true,
		},
	}
	// Code packs are checked against the finished rules; declaration order is their default position.
	const packs = Object.entries(input.creditPacks ?? {}).map(
		([key, pack], index) =>
			[key, parseCreditPack(catalog, { sortOrder: index, ...pack, key })] as const,
	)
	const packProblems = packs.flatMap(([key, pack]) =>
		pack.ok ? [] : [`pack ${key}: ${pack.error.message}`],
	)
	invariant(packProblems.length === 0, `Invalid billing catalog: ${packProblems.join('; ')}`)
	return {
		...catalog,
		creditPacks: Object.fromEntries(
			packs.flatMap(([key, pack]) => (pack.ok ? [[key, pack.value]] : [])),
		),
	}
}

/** @description The account types a plan accepts. */
export function planAccounts(catalog: BillingCatalog, plan: string): readonly AccountType[] {
	return catalog.plans[plan]?.accounts ?? catalog.accounts
}

export { keysOf } from './catalog-types.js'
