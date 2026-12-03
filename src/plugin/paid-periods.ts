/**
 * @description Paid periods: what a subscription provider confirmed was paid, as immutable evidence
 * for entitlement and the plan's credits in each window.
 */

import type { CollectionConfig, Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

import { currentPeriod, windowGrant } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { accessFrom, accountRef, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'
import { writesOf } from './writes.js'
import { withoutAuthorship } from './authorship.js'

/** @description Paid invoice lines: staff read them; only billing writes them. */
export function paidPeriodsCollection(ports: CollectionPorts): CollectionConfig {
	return {
		slug: ports.slugs.paidPeriods,
		admin: { group: ports.group },
		...withoutAuthorship,
		versions: false,
		access: {
			read: accessFrom(ports.access.read),
			create: () => false,
			update: () => false,
			delete: () => false,
		},
		fields: [
			{ name: 'key', type: 'text', unique: true, required: true },
			{
				name: 'account',
				type: 'relationship',
				relationTo: ports.accountsSlug,
				index: true,
				required: true,
			},
			{ name: 'subscription', type: 'text', required: true },
			{ name: 'plan', type: 'text', required: true },
			{ name: 'credits', type: 'number', required: true },
			{ name: 'start', type: 'date', required: true },
			{ name: 'end', type: 'date', required: true },
			{ name: 'annual', type: 'checkbox', required: true },
			{ name: 'proration', type: 'checkbox', required: true },
		],
	}
}
const paidRow = z.object({
	key: z.string(),
	subscription: z.string(),
	plan: z.string(),
	credits: z.number(),
	start: z.coerce.date(),
	end: z.coerce.date(),
	annual: z.boolean(),
	proration: z.boolean(),
})

export async function paidAccess(
	payload: Payload,
	catalog: BillingCatalog,
	account: string,
	now: Date,
	req?: PayloadRequest,
) {
	const result = await payload.find({
		...(req ? { req } : {}),
		collection: slugsOf(payload).paidPeriods,
		where: {
			and: [
				{ account: { equals: account } },
				{ end: { greater_than: now.toISOString() } },
				{ start: { less_than_equal: now.toISOString() } },
			],
		},
		pagination: false,
		limit: 0,
		depth: 0,
		sort: ['-start', '-id'],
		overrideAccess: true,
	})
	const rows = result.docs.map((row) => paidRow.parse(row))
	const latest = rows[0]
	if (!latest) {
		return null
	}
	const changes = rows.filter(
		(row) => row.subscription === latest.subscription && row.end.getTime() === latest.end.getTime(),
	)
	const anchor = changes.find((row) => !row.proration)
	if (!anchor) {
		return null
	}
	const subscription = { start: anchor.start, end: latest.end, annual: anchor.annual }
	const window = currentPeriod(now, subscription)
	return {
		plan: latest.plan,
		subscription,
		credits: windowGrant(window.start, window.end, changes, {
			integerCredits: catalog.integerCredits,
		}),
	}
}

/** @description A paid stretch of a subscription, as its provider reports it. */
export interface PaidPeriod {
	/** @description Unique per paid line at the provider, such as an invoice line id. */
	readonly key: string
	readonly account: string
	/** @description The provider's subscription reference. */
	readonly subscription: string
	readonly plan: string
	readonly start: Date
	readonly end: Date
	readonly annual: boolean
	/** @description Whether this pays for part of a period after a mid-period plan change. */
	readonly proration: boolean
}

/**
 * @description Records a paid stretch of a subscription once: it grants the plan's access and
 * credits for that time. A replayed report finds its key and records nothing.
 */
export async function recordPaidPeriod(
	payload: Payload,
	catalog: BillingCatalog,
	period: PaidPeriod,
): Promise<void> {
	const collection = slugsOf(payload).paidPeriods
	const data = {
		key: period.key,
		account: accountRef(payload, period.account),
		subscription: period.subscription,
		plan: period.plan,
		credits: catalog.plans[period.plan]?.grants['credits'] ?? 0,
		start: period.start.toISOString(),
		end: period.end.toISOString(),
		annual: period.annual,
		proration: period.proration,
	}
	try {
		await writesOf(payload).create({ collection, data, overrideAccess: true })
	} catch (error) {
		const seen = await payload.count({
			collection,
			where: { key: { equals: period.key } },
			overrideAccess: true,
		})
		if (seen.totalDocs === 0) {
			throw error
		}
	}
}
