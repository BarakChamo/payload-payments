import { APIError } from 'payload'
import type { CollectionConfig, Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

/**
 * @description Time-limited account access layered over a subscription. Grants convey features and
 * higher limits; credit and invoice records have separate owners.
 */
import { planAccounts } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { accountById } from './accounts.js'
import { withoutAuthorship } from './authorship.js'
import { accessFrom, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'

const grant = z.object({ plan: z.string(), expiresAt: z.iso.datetime() })

/**
 * @description Operators issue audited grants through Payload; the unique key identifies the
 * originating event. A revocation records its time and preserves the event key.
 */
export function accessGrantCollection(
	catalog: BillingCatalog,
	ports: CollectionPorts,
): CollectionConfig {
	return {
		slug: ports.slugs.accessGrants,
		admin: { group: ports.group, useAsTitle: 'reason' },
		...withoutAuthorship,
		versions: false,
		access: {
			read: accessFrom(ports.access.read),
			create: accessFrom(ports.access.catalog),
			update: accessFrom(ports.access.catalog),
			delete: () => false,
		},
		hooks: {
			beforeValidate: [
				async ({ data, req, operation, originalDoc }) => {
					if (operation === 'update') {
						const revoke = z.object({ revokedAt: z.iso.datetime() }).safeParse(data)
						if (!revoke.success) {
							throw new APIError('Supply a revocation timestamp.', 400)
						}
						const previous = z.looseObject({ revokedAt: z.string().nullish() }).parse(originalDoc)
						return { ...previous, revokedAt: previous.revokedAt ?? new Date().toISOString() }
					}
					const input = z
						.object({
							account: z.union([z.string(), z.number()]),
							plan: z.string(),
							expiresAt: z.coerce.date(),
						})
						.safeParse(data)
					if (!input.success || input.data.expiresAt.getTime() <= Date.now()) {
						throw new APIError('Choose an account, plan and future expiration.', 400)
					}
					const account = await accountById(req.payload, String(input.data.account), req)
					if (
						!account ||
						!Object.hasOwn(catalog.plans, input.data.plan) ||
						!planAccounts(catalog, input.data.plan).includes(account.type)
					) {
						throw new APIError('This plan is unavailable for this account.', 400)
					}
					return { ...data, issuedBy: req.user ? String(req.user.id) : null, revokedAt: null }
				},
			],
		},
		fields: [
			{ name: 'key', type: 'text', required: true, unique: true },
			{
				name: 'account',
				type: 'relationship',
				relationTo: ports.accountsSlug,
				required: true,
				index: true,
			},
			{ name: 'plan', type: 'text', required: true },
			{ name: 'issuedBy', type: 'text', admin: { readOnly: true } },
			{ name: 'revokedAt', type: 'date' },
			{ name: 'reason', type: 'text', required: true },
			{ name: 'expiresAt', type: 'date', required: true, index: true },
		],
	}
}

/**
 * @description Resolve an authorized account's feature and limit snapshot at the same instant as
 * its base plan. Overlapping grants can only add access.
 */
export async function accountEntitlements(
	payload: Payload,
	catalog: BillingCatalog,
	account: string,
	plan: string,
	now: Date,
	req?: PayloadRequest,
) {
	const rows = await payload.find({
		...(req ? { req } : {}),
		collection: slugsOf(payload).accessGrants,
		depth: 0,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		where: {
			and: [
				{ account: { equals: account } },
				{ expiresAt: { greater_than: now.toISOString() } },
				{ createdAt: { less_than_equal: now.toISOString() } },
				{
					or: [
						{ revokedAt: { exists: false } },
						{ revokedAt: { greater_than: now.toISOString() } },
					],
				},
			],
		},
	})
	const accessGrants = rows.docs
		.map((row) => grant.parse(row))
		.filter((row) => Object.hasOwn(catalog.plans, row.plan))
	const plans = [plan, ...accessGrants.map((row) => row.plan)].flatMap(
		(key) => catalog.plans[key] ?? [],
	)
	const included = new Set(plans.flatMap((entry) => entry.features ?? []))
	const features = Object.fromEntries(
		Object.keys(catalog.features ?? {}).map((key) => [key, included.has(key)]),
	)
	const limits: Record<string, number> = {}
	for (const entry of plans) {
		for (const [key, amount] of Object.entries(entry.limits)) {
			limits[key] = Math.max(limits[key] ?? 0, amount)
		}
	}
	return { accessGrants, features, limits }
}
