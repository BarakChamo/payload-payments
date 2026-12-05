/**
 * @description Wire contract for billing's routes (under `<api>/billing` by default, where `<api>`
 * is the host's Payload API route): the signed-in caller's accounts and the public catalog, and the
 * catalog-typed schemas clients parse them with. The command schemas (debits, checkout, offers,
 * refunds) live in `http-commands.ts` and the catalog projection in `public-catalog.ts`; both are
 * re-exported here. The plugin's endpoints produce these shapes; browser and server clients parse
 * them.
 */

import { z } from 'zod'

import { keysOf } from './catalog-types.js'
import type { BillingCatalog } from './catalog-types.js'

export {
	DEBIT_ERROR_CODES,
	RESERVATION_ERROR_CODES,
	RESERVATION_STATUSES,
	allocationSchema,
	billingErrorResponseSchema,
	captureRequestSchema,
	checkoutRequestSchema,
	checkoutResponseSchema,
	debitResponseSchema,
	extendRequestSchema,
	failurePolicySchema,
	offerPurchaseRequestSchema,
	offerPurchaseResponseSchema,
	refundRequestSchema,
	refundResponseSchema,
	releaseResponseSchema,
	reservationSchema,
	reservationStatusSchema,
} from './http-commands.js'
export type {
	BillingErrorResponse,
	CheckoutRequest,
	DebitErrorCode,
	DebitRequest,
	DebitResponse,
	FailurePolicy,
	OfferPurchaseRequest,
	ReservationResponse,
	ReservationTerms,
} from './http-commands.js'
export {
	HISTORY_PAGE,
	historyEntrySchema,
	historyPageSchema,
	paymentSummarySchema,
	paymentsPageSchema,
	subscriptionResponseSchema,
} from './http-history.js'
export type {
	HistoryEntry,
	HistoryPage,
	PaymentSummary,
	PaymentsPage,
	SubscriptionResponse,
} from './http-history.js'
export { publicCatalog } from './public-catalog.js'

const accountType = z.enum(['personal', 'team'])

const counts = z.record(z.string(), z.number())
const priceSchema = z.object({ annual: z.number().optional(), monthly: z.number() })
const remainingSchema = z.object({
	credits: z.number(),
	/**
	 * @description Units left of each meter's included allowance. Only meters the account's plan
	 * includes units of appear: a meter missing here has no allowance (every use costs credits), so a
	 * free plan that includes none sends `{}`. Read a meter as possibly absent, never as always
	 * present.
	 */
	meters: counts,
})

const planSchema = z.object({
	enrollment: z.enum(['invite', 'self_serve']).optional(),
	features: z.array(z.string()).optional(),
	actions: z.array(z.string()),
	dailyLimits: counts.optional(),
	accounts: z.array(accountType),
	credits: z.number(),
	grants: counts,
	key: z.string(),
	label: z.string(),
	limits: counts,
	price: priceSchema.nullable(),
})

const activitySchema = z.object({
	id: z.string(),
	date: z.string(),
	label: z.string(),
	credits: z.number(),
})

const actionSchema = z.object({
	code: z.enum(['AVAILABLE', 'FEATURE_LOCKED', 'QUOTA_EXHAUSTED', 'INSUFFICIENT_CREDITS']),
	message: z.string(),
	dailyRemaining: z.number().nullable(),
	resetsAt: z.string().nullable(),
})
const scheduledChange = z.object({ plan: z.string(), effectiveAt: z.iso.datetime() })
const accessGrant = z.object({ plan: z.string(), expiresAt: z.iso.datetime() })
const typeBalance = z.object({
	type: z.string(),
	label: z.string(),
	credits: z.number(),
	nextExpiry: z.object({ at: z.iso.datetime(), credits: z.number() }).nullable(),
})
const accountSchema = z.object({
	/** @description Spendable credits per credit type, with each type's next expiry. */
	balances: z.array(typeBalance).optional(),
	/** @description Credits owed after a chargeback; later credits repay it first. */
	debt: z.number().optional(),
	features: z.record(z.string(), z.boolean()).optional(),
	accessGrants: z.array(accessGrant).optional(),
	eligiblePlans: z.array(z.string()).optional(),
	actions: z.record(z.string(), actionSchema),
	scheduledChange: scheduledChange.nullable(),
	heldCredits: z.number(),
	spendableCredits: z.number(),
	includedGrant: z.number(),
	canManage: z.boolean(),
	history: z.array(activitySchema).default([]),
	id: z.string(),
	limits: counts,
	name: z.string(),
	periodEnd: z.string(),
	paidThrough: z.iso.datetime().nullable().optional(),
	trialEnd: z.iso.datetime().nullable().optional(),
	cancelsAt: z.iso.datetime().nullable().optional(),
	plan: z.string(),
	purchased: z.number(),
	remaining: remainingSchema,
	role: z.string(),
	status: z.string(),
	type: accountType,
})
export type BillingAccount = z.infer<typeof accountSchema>

/** @description One lot a pack issues: its credit type's label and expiry, for display. */
const packGrantSchema = z.object({
	type: z.string(),
	label: z.string(),
	credits: z.number(),
	/** @description Days the lot lasts once issued; null when the type never expires. */
	expiresAfterDays: z.number().nullable(),
})
const packSchema = z.object({
	/** @description The total credits the pack issues across its credit types. */
	credits: z.number(),
	key: z.string(),
	label: z.string(),
	price: z.number(),
	/** @description The lots the pack issues, one per credit type, in the order the pack states them. */
	grants: z.array(packGrantSchema),
	/** @description Explicit price points by currency, the primary one included. */
	prices: counts.optional(),
})
const creditTypeSchema = z.object({
	key: z.string(),
	label: z.string(),
	priority: z.number(),
	expiresAfterDays: z.number().nullable(),
})
const offerSchema = z.object({
	key: z.string(),
	label: z.string(),
	plan: z.string(),
	durationDays: z.number(),
	credits: z.number(),
})
const meterSchema = z.object({
	billsOverage: z.boolean(),
	credits: z.number(),
	key: z.string(),
	label: z.string(),
	unit: z.string(),
})
const catalogSchema = z.object({
	defaultPlan: z.string().optional(),
	features: z.record(z.string(), z.string()).optional(),
	/** @description The packs on sale, code-owned and admin-managed, in storefront order. */
	creditPacks: z.array(packSchema),
	currency: z.string(),
	currencies: z.array(z.string()).optional(),
	/** @description Packs without a price point in a currency convert the primary price at checkout. */
	converts: z.boolean().optional(),
	creditTypes: z.array(creditTypeSchema).optional(),
	offers: z.array(offerSchema).optional(),
	integerCredits: z.boolean().optional(),
	meters: z.array(meterSchema),
	plans: z.array(planSchema),
})

export const providerSchema = z.object({ name: z.string(), currencies: z.array(z.string()) })

/** @description `GET <base>/accounts`. */
export const accountsResponseSchema = z.object({
	payerId: z.string().nullable(),
	accountTypes: z.array(accountType),
	accounts: z.array(accountSchema),
	catalog: catalogSchema,
	/** @description Who bills subscriptions and whether it has a portal; null when off. */
	subscriptions: z.object({ provider: z.string(), portal: z.boolean() }).nullable(),
	/** @description Payment providers that sell credit packs, with the currencies each accepts. */
	providers: z.array(providerSchema).optional(),
})
export type AccountsResponse = z.infer<typeof accountsResponseSchema>

/** @description Validate remote identifiers against the local product catalog before UI consumption. */
export function billingSchemas<
	M extends string,
	P extends string,
	L extends string,
	F extends string,
>(catalog: BillingCatalog<M, P, L, F>) {
	const planKey = z.enum(keysOf(catalog.plans))
	const meterKey = z.enum(keysOf(catalog.meters))
	const featureKey = z.enum(catalog.features ? keysOf(catalog.features) : [])
	const limitKey = z.enum(keysOf<L>(catalog.plans[catalog.freePlan].limits))
	const dailyLimits = z.partialRecord(meterKey, z.number()).optional()
	const typedLimits = z.record(limitKey, z.number())
	const plans = z.array(
		planSchema.extend({
			key: planKey,
			features: z.array(featureKey).optional(),
			limits: typedLimits,
			dailyLimits,
			actions: z.array(meterKey),
		}),
	)
	const meters = z.array(meterSchema.extend({ key: meterKey }))
	const featureLabels = z.record(featureKey, z.string()).optional()
	const typedGrant = accessGrant.extend({ plan: planKey })
	const product = catalogSchema.extend({
		defaultPlan: planKey.optional(),
		plans,
		meters,
		features: featureLabels,
	})
	const account = accountSchema.extend({
		accessGrants: z.array(typedGrant).optional(),
		features: z.record(featureKey, z.boolean()).optional(),
		limits: typedLimits,
		eligiblePlans: z.array(planKey).optional(),
		plan: planKey,
		actions: z.record(meterKey, actionSchema),
	})
	const accounts = accountsResponseSchema
		.extend({ catalog: product, accounts: z.array(account) })
		.refine(
			(data) => data.payerId === null || data.accounts.some((entry) => entry.id === data.payerId),
			'Unknown payer in billing snapshot',
		)
	return { catalog: product, accounts }
}
