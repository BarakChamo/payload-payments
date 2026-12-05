/**
 * @description Wire contract for an account's billing history under the billing base path: its
 * ledger a page at a time, its payments and its subscription. Members of the account and staff read
 * them. Re-exported by `payload-payments/http`.
 */

import { z } from 'zod'

import { ENTRY_KINDS } from './plugin/slugs.js'

/** @description How many rows a history page holds when the caller does not say, and at most. */
export const HISTORY_PAGE = { default: 50, max: 200 } as const

/**
 * @description One ledger row as a member sees it. Usage and spends carry what they drew
 * (`included` units, `periodCredits`, `purchasedCredits`, `overage`); purchases and adjustments
 * carry the `credits` they added (negative to remove). Internal bookkeeping (lots, draws,
 * positions) stays out.
 */
export const historyEntrySchema = z.object({
	id: z.string(),
	sequence: z.number(),
	kind: z.enum(ENTRY_KINDS),
	createdAt: z.iso.datetime(),
	operation: z.string().optional(),
	meter: z.string().optional(),
	quantity: z.number(),
	included: z.number(),
	periodCredits: z.number(),
	purchasedCredits: z.number(),
	overage: z.number(),
	credits: z.number(),
	debt: z.number(),
	reason: z.string().optional(),
	label: z.string().optional(),
	offer: z.string().optional(),
	payment: z.string().optional(),
	note: z.string().optional(),
	/**
	 * @description Whether the row counts toward the balance. Rows backfilled at a non-positive
	 * position never did; only staff see them.
	 */
	counted: z.boolean(),
	/**
	 * @description Whether the row is activity the account sees, as the balance's `history` shows it.
	 * A capture's row is bookkeeping (`false`): its reservation's row already took the credits.
	 */
	activity: z.boolean(),
	/**
	 * @description The row's label and the credits it moved, rounded, as the balance's `history`
	 * shows them.
	 */
	display: z.object({ label: z.string(), credits: z.number() }),
})
export type HistoryEntry = z.infer<typeof historyEntrySchema>

/**
 * @description `GET <base>/accounts/:id/ledger?cursor&limit`: rows newest first. Pass `nextCursor`
 * back as `cursor` for the next page; it is `null` on the last. Members see the rows that count;
 * staff also see backfilled rows that never did (`counted: false`), after them.
 */
export const historyPageSchema = z.object({
	entries: z.array(historyEntrySchema),
	nextCursor: z.string().nullable(),
})
export type HistoryPage = z.infer<typeof historyPageSchema>

/** @description One payment as a member sees it; amounts are minor units of `currency`. */
export const paymentSummarySchema = z.object({
	reference: z.string(),
	provider: z.string(),
	status: z.enum(['pending', 'confirmed', 'failed']),
	pack: z.string(),
	label: z.string(),
	currency: z.string(),
	amount: z.number(),
	refunded: z.number(),
	dispute: z.enum(['none', 'open', 'won', 'lost']),
	/** @description Read as `none` when absent: servers before 0.4.0 do not send it. */
	review: z.enum(['none', 'flagged', 'held', 'released']).default('none'),
	credits: z.number(),
	createdAt: z.iso.datetime(),
	confirmedAt: z.iso.datetime().nullable(),
})
export type PaymentSummary = z.infer<typeof paymentSummarySchema>

/** @description `GET <base>/accounts/:id/payments?cursor&limit`: payments newest first. */
export const paymentsPageSchema = z.object({
	payments: z.array(paymentSummarySchema),
	nextCursor: z.string().nullable(),
})
export type PaymentsPage = z.infer<typeof paymentsPageSchema>

const isoDate = z.iso.datetime().nullable()

const subscriptionStatus = z.enum([
	'incomplete',
	'trialing',
	'active',
	'past_due',
	'unpaid',
	'canceled',
])
const subscriptionSchema = z.object({
	provider: z.string(),
	plan: z.string(),
	status: subscriptionStatus,
	annual: z.boolean(),
	periodStart: isoDate,
	periodEnd: isoDate,
	trialEnd: isoDate,
	cancelAt: isoDate,
	scheduledChange: z.object({ plan: z.string(), at: z.iso.datetime() }).nullable(),
})
/**
 * @description `GET <base>/accounts/:id/subscription`: the account's live subscription, else its
 * latest, else `null`.
 */
export const subscriptionResponseSchema = z.object({ subscription: subscriptionSchema.nullable() })
export type SubscriptionResponse = z.infer<typeof subscriptionResponseSchema>
