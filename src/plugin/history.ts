/**
 * @description Reading an account's billing history: its ledger newest first a page at a time, its
 * payments, and its latest subscription, in the shapes `payload-payments/http` parses. The history
 * endpoints and the admin overview read through these; callers authorize first.
 */

import type { Payload, Where } from 'payload'
import { z } from 'zod'

import type {
	HistoryEntry,
	HistoryPage,
	PaymentSummary,
	PaymentsPage,
	SubscriptionResponse,
} from '../http-history.js'
import type { BalanceState, BillingCatalog } from '../index.js'
import { activityOf, isActivity } from './balance.js'
import { stateOf } from './entries.js'
import { slugsOf } from './ports.js'
import { ledgerRow } from './rows.js'
import type { LedgerRow } from './rows.js'
import { SUBSCRIPTION_STATUSES, subscriptionOf } from './subscription-records.js'
import type { SubscriptionRecord } from './subscription-records.js'

const paymentRow = z.object({
	reference: z.string(),
	provider: z.string(),
	status: z.enum(['pending', 'confirmed', 'failed']),
	pack: z.string(),
	label: z.string(),
	currency: z.string(),
	amount: z.number(),
	refunded: z.number().nullish(),
	dispute: z.enum(['none', 'open', 'won', 'lost']),
	review: z
		.enum(['none', 'flagged', 'held', 'released'])
		.nullish()
		.transform((value) => value ?? 'none'),
	credits: z.number(),
	createdAt: z.coerce.date(),
	confirmedAt: z.coerce.date().nullish(),
})

const optional = (name: string, value: string | undefined) =>
	value === undefined ? {} : { [name]: value }

const iso = (date: Date | undefined) => date?.toISOString() ?? null

/** @description A ledger row as members see it, labelled as the account's activity reads it. */
function historyEntry(catalog: BillingCatalog, state: BalanceState, row: LedgerRow): HistoryEntry {
	return {
		id: row.key,
		sequence: row.sequence,
		kind: row.kind,
		createdAt: row.createdAt.toISOString(),
		quantity: row.quantity,
		included: row.included,
		periodCredits: row.periodCredits,
		purchasedCredits: row.purchasedCredits,
		overage: row.overage,
		credits: row.credits,
		debt: row.debt,
		counted: row.sequence > 0,
		activity: isActivity(row),
		display: activityOf(catalog, row, state),
		...optional('operation', row.operation),
		...optional('meter', row.meter),
		...optional('reason', row.reason),
		...optional('label', row.label),
		...optional('offer', row.offer),
		...optional('payment', row.payment),
		...optional('note', row.note),
	}
}

/** @description A subscription as members see it. */
function subscriptionView(
	record: SubscriptionRecord,
): NonNullable<SubscriptionResponse['subscription']> {
	return {
		provider: record.provider,
		plan: record.plan,
		status: record.status,
		annual: record.annual,
		periodStart: iso(record.periodStart),
		periodEnd: iso(record.periodEnd),
		trialEnd: iso(record.trialEnd),
		cancelAt: iso(record.cancelAt),
		scheduledChange:
			record.scheduledChange === undefined
				? null
				: { plan: record.scheduledChange.plan, at: record.scheduledChange.at.toISOString() },
	}
}

/**
 * @description A page of the account's ledger, newest first, before `cursor` (a sequence). Backfilled
 * rows sit at non-positive positions and never counted: only `staff` see them. Rows are labelled
 * against `state`, the account's balance state, read when the caller has none.
 */
export async function ledgerPage(
	payload: Payload,
	catalog: BillingCatalog,
	account: string,
	page: { readonly cursor?: number | undefined; readonly limit: number; readonly staff: boolean },
	state?: BalanceState,
): Promise<HistoryPage> {
	const position: Where[] = [
		page.cursor === undefined
			? { sequence: { exists: true } }
			: { sequence: { less_than: page.cursor } },
		...(page.staff ? [] : [{ sequence: { greater_than: 0 } }]),
	]
	// One row past the page tells whether another page follows.
	const found = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: page.limit + 1,
		pagination: false,
		overrideAccess: true,
		sort: '-sequence',
		where: { and: [{ account: { equals: account } }, ...position] },
	})
	const rows = found.docs.slice(0, page.limit).map((document) => ledgerRow.parse(document))
	const last = rows.at(-1)
	const more = found.docs.length > page.limit && last !== undefined
	const labelled = state ?? (await stateOf(payload, catalog, account))
	return {
		entries: rows.map((row) => historyEntry(catalog, labelled, row)),
		nextCursor: more ? String(last.sequence) : null,
	}
}

/** @description A stored payment as members see it. */
function summaryOf(document: unknown): PaymentSummary {
	const row = paymentRow.parse(document)
	return {
		...row,
		refunded: row.refunded ?? 0,
		createdAt: row.createdAt.toISOString(),
		confirmedAt: row.confirmedAt?.toISOString() ?? null,
	}
}

/** @description The payment with this reference as members see it, if there is one. */
export async function paymentSummary(
	payload: Payload,
	reference: string,
): Promise<PaymentSummary | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).payments,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { reference: { equals: reference } },
	})
	return found.docs[0] === undefined ? undefined : summaryOf(found.docs[0])
}

/** @description A page of the account's payments, newest first; pages count from 1. */
export async function paymentsPage(
	payload: Payload,
	account: string,
	page: { readonly page: number; readonly limit: number },
): Promise<PaymentsPage> {
	const number = Math.max(page.page, 1)
	const found = await payload.find({
		collection: slugsOf(payload).payments,
		depth: 0,
		limit: page.limit,
		page: number,
		overrideAccess: true,
		sort: '-createdAt',
		where: { account: { equals: account } },
	})
	const payments = found.docs.map((document) => summaryOf(document))
	return { payments, nextCursor: found.hasNextPage ? String(number + 1) : null }
}

/** @description The account's live subscription, else its latest in any status, else `null`. */
export async function latestSubscription(
	payload: Payload,
	account: string,
): Promise<SubscriptionResponse['subscription']> {
	const record =
		(await subscriptionOf(payload, account)) ??
		(await subscriptionOf(payload, account, SUBSCRIPTION_STATUSES))
	return record === undefined ? null : subscriptionView(record)
}
