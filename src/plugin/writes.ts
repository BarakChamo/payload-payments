/**
 * @description Writing rows in billing's own collections. Their slugs are the host's choice, so the
 * host's generated Payload types may not describe them, or may describe them under other names with
 * the host's id types. Billing types the rows it writes itself, through this structural view of the
 * Local API, and parses what it reads.
 */

import type { CollectionSlug, Payload, PayloadRequest, RequestContext, Where } from 'payload'

/** @description What billing passes to `payload.create` for one of its collections. */
interface BillingCreate {
	readonly collection: CollectionSlug
	readonly data: Readonly<Record<string, unknown>>
	readonly overrideAccess: boolean
	readonly context?: RequestContext
	readonly req?: Partial<PayloadRequest>
}

/** @description What billing passes to `payload.update` for rows of one of its collections. */
interface BillingUpdate extends BillingCreate {
	readonly where: Where
}

/**
 * @description The Local API's `create` and `update`, as billing calls them for its own
 * collections. Method signatures on purpose: their parameters compare bivariantly, so the Local
 * API's generic methods, whose data a host's generated types narrow per slug, satisfy this view
 * without a cast.
 */
export interface BillingWrites {
	create: (options: BillingCreate) => Promise<unknown>
	update: (options: BillingUpdate) => Promise<{ readonly docs: readonly unknown[] }>
}

/** @description The Local API's writes for billing's own collections. */
export const writesOf = (payload: Payload): BillingWrites => payload
