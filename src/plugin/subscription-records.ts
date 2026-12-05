/**
 * @description Billing's own record of subscriptions and provider customers. A subscription
 * provider reports what happened at the provider through these operations, and billing reads plans,
 * trials, cancellations and scheduled changes from them, so no host collection and no provider API
 * is consulted to answer what an account is on. Rows are keyed by provider and reference, so a
 * replayed or out-of-order report updates the same row.
 */

import type { CollectionConfig, Payload, PayloadRequest, Where } from 'payload'
import { z } from 'zod'

import { withoutAuthorship } from './authorship.js'
import { accessFrom, accountRef, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'
import { writesOf } from './writes.js'

/** @description Where a subscription stands at its provider. */
export const SUBSCRIPTION_STATUSES = [
	'incomplete',
	'trialing',
	'active',
	'past_due',
	'unpaid',
	'canceled',
] as const

/** @description Where a subscription stands at its provider. */
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number]

/** @description Statuses the provider still bills, so an account may not start another. */
export const LIVE_STATUSES: readonly SubscriptionStatus[] = [
	'trialing',
	'active',
	'past_due',
	'unpaid',
]

/** @description A subscription as its provider last reported it. */
export interface SubscriptionRecord {
	readonly account: string
	readonly provider: string
	/** @description The provider's id for the subscription. */
	readonly reference: string
	readonly plan: string
	readonly status: SubscriptionStatus
	readonly annual: boolean
	readonly periodStart: Date | undefined
	readonly periodEnd: Date | undefined
	readonly trialEnd: Date | undefined
	/** @description When the subscription ends, if it is set to. */
	readonly cancelAt: Date | undefined
	/** @description A plan change waiting for a later date, such as a downgrade at renewal. */
	readonly scheduledChange: { readonly plan: string; readonly at: Date } | undefined
}

export const relationId = z.union([z.string(), z.number()]).transform(String)
const optionalDate = z.coerce
	.date()
	.nullish()
	.transform((value) => value ?? undefined)
const subscriptionRow = z.object({
	account: relationId,
	provider: z.string(),
	reference: z.string(),
	plan: z.string(),
	status: z.enum(SUBSCRIPTION_STATUSES),
	annual: z.boolean().nullish(),
	periodStart: optionalDate,
	periodEnd: optionalDate,
	trialEnd: optionalDate,
	cancelAt: optionalDate,
	scheduledPlan: z.string().nullish(),
	scheduledAt: optionalDate,
})

function toRecord(document: unknown): SubscriptionRecord {
	const row = subscriptionRow.parse(document)
	return {
		account: row.account,
		provider: row.provider,
		reference: row.reference,
		plan: row.plan,
		status: row.status,
		annual: row.annual === true,
		periodStart: row.periodStart,
		periodEnd: row.periodEnd,
		trialEnd: row.trialEnd,
		cancelAt: row.cancelAt,
		scheduledChange:
			row.scheduledPlan === null || row.scheduledPlan === undefined || row.scheduledAt === undefined
				? undefined
				: { plan: row.scheduledPlan, at: row.scheduledAt },
	}
}

/**
 * @description What collections providers report into share: billing's readers read them, nobody
 * edits them by hand, and they keep no versions (each row is replaced by the next report).
 */
export function providerRecords(ports: CollectionPorts) {
	return {
		...withoutAuthorship,
		versions: false,
		access: {
			read: accessFrom(ports.access.read),
			create: () => false,
			update: () => false,
			delete: () => false,
		},
	} satisfies Partial<CollectionConfig>
}

/** @description Subscriptions: staff read them; only providers write them, through billing. */
export function subscriptionsCollection(ports: CollectionPorts): CollectionConfig {
	return {
		slug: ports.slugs.subscriptions,
		admin: {
			group: ports.group,
			useAsTitle: 'reference',
			defaultColumns: ['account', 'plan', 'status', 'provider', 'periodEnd'],
		},
		...providerRecords(ports),
		fields: [
			{ name: 'key', type: 'text', unique: true, required: true, admin: { hidden: true } },
			{
				name: 'account',
				type: 'relationship',
				relationTo: ports.accountsSlug,
				index: true,
				required: true,
			},
			{ name: 'provider', type: 'text', required: true },
			{ name: 'reference', type: 'text', required: true },
			{ name: 'plan', type: 'text', required: true },
			{ name: 'status', type: 'select', options: [...SUBSCRIPTION_STATUSES], required: true },
			{ name: 'annual', type: 'checkbox', defaultValue: false },
			{ name: 'periodStart', type: 'date' },
			{ name: 'periodEnd', type: 'date' },
			{ name: 'trialEnd', type: 'date' },
			{ name: 'cancelAt', type: 'date' },
			{ name: 'scheduledPlan', type: 'text' },
			{ name: 'scheduledAt', type: 'date' },
		],
	}
}

/** @description The unique key of a provider's subscription or customer. */
export const keyOf = (provider: string, reference: string) => `${provider}:${reference}`

/**
 * @description Records a subscription as its provider reports it, creating or replacing the row for
 * its provider and reference. Reports are idempotent: the latest wins.
 */
export async function recordSubscription(
	payload: Payload,
	report: SubscriptionRecord,
	req?: Partial<PayloadRequest>,
): Promise<void> {
	const key = keyOf(report.provider, report.reference)
	const collection = slugsOf(payload).subscriptions
	const data = {
		key,
		account: accountRef(payload, report.account),
		provider: report.provider,
		reference: report.reference,
		plan: report.plan,
		status: report.status,
		annual: report.annual,
		periodStart: report.periodStart?.toISOString() ?? null,
		periodEnd: report.periodEnd?.toISOString() ?? null,
		trialEnd: report.trialEnd?.toISOString() ?? null,
		cancelAt: report.cancelAt?.toISOString() ?? null,
		scheduledPlan: report.scheduledChange?.plan ?? null,
		scheduledAt: report.scheduledChange?.at.toISOString() ?? null,
	}
	const options = { overrideAccess: true, ...(req === undefined ? {} : { req }) }
	const writes = writesOf(payload)
	const updated = await writes.update({
		...options,
		collection,
		data,
		where: { key: { equals: key } },
	})
	if (updated.docs.length > 0) {
		return
	}
	try {
		await writes.create({ ...options, collection, data })
	} catch (error) {
		// A concurrent report created the row first; apply this one over it.
		const retried = await writes.update({
			...options,
			collection,
			data,
			where: { key: { equals: key } },
		})
		if (retried.docs.length === 0) {
			throw error
		}
	}
}

async function findSubscriptions(
	payload: Payload,
	where: Where,
	req?: Partial<PayloadRequest>,
): Promise<readonly SubscriptionRecord[]> {
	const found = await payload.find({
		...(req === undefined ? {} : { req }),
		collection: slugsOf(payload).subscriptions,
		depth: 0,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		sort: '-periodEnd',
		where,
	})
	return found.docs.map(toRecord)
}

/** @description The account's latest subscription in one of `statuses`, by period end. */
export async function subscriptionOf(
	payload: Payload,
	accountId: string,
	statuses: readonly SubscriptionStatus[] = LIVE_STATUSES,
	req?: Partial<PayloadRequest>,
): Promise<SubscriptionRecord | undefined> {
	const [latest] = await findSubscriptions(
		payload,
		{ and: [{ account: { equals: accountId } }, { status: { in: [...statuses] } }] },
		req,
	)
	return latest
}

/** @description A subscription by its provider and reference. */
export async function subscriptionByReference(
	payload: Payload,
	provider: string,
	reference: string,
): Promise<SubscriptionRecord | undefined> {
	const [found] = await findSubscriptions(payload, {
		key: { equals: keyOf(provider, reference) },
	})
	return found
}

/** @description Whether the account has ever had a trial, at any provider. */
export async function hadTrial(payload: Payload, accountId: string): Promise<boolean> {
	const trials = await payload.count({
		collection: slugsOf(payload).subscriptions,
		overrideAccess: true,
		where: { and: [{ account: { equals: accountId } }, { trialEnd: { exists: true } }] },
	})
	return trials.totalDocs > 0
}
