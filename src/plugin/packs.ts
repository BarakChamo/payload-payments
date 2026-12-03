/**
 * @description The credit packs on sale, from both owners: packs product code declares in the
 * catalog, and the `billing-credit-packs` collection admins edit, checked against the catalog on
 * every save. Also the reads checkout and the account snapshot use, which merge both into one
 * storefront order, and the boot seed that creates a product's starter packs once. A code pack's
 * key is reserved: code wins over a stored pack with the same key. Stored packs are archived
 * (`active` off), never deleted, so a key always names the same pack in payment history.
 */

import { err } from '@tenets/result'
import type { Result } from '@tenets/result'
import { APIError } from 'payload'
import type { CollectionConfig, Payload, Where } from 'payload'
import { z } from 'zod'

import { normalizeCurrency, parseCreditPack } from '../index.js'
import type { BillingCatalog, CreditPack, PackError } from '../index.js'
import { accessFrom, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'

/** @description A storefront lists a handful of packs; reads stop here rather than grow unbounded. */
const MAX_PACKS = 100

const priceRows = z.array(z.object({ currency: z.string(), amount: z.number() }))
const grantRows = z.array(z.object({ type: z.string(), credits: z.number() }))
const packDocument = z.record(z.string(), z.unknown())

/** @description Values a row list repeats, in order of their second appearance. */
function repeatedIn(values: readonly string[]): readonly string[] {
	return values.filter((value, index) => values.indexOf(value) !== index)
}

/**
 * @description A stored or submitted pack document checked against the catalog: its grant and
 * price rows become the pure parser's records, and a credit type or currency listed twice is a
 * problem of its own.
 */
function storedPack(
	catalog: BillingCatalog,
	data: Readonly<Record<string, unknown>>,
): Result<CreditPack, PackError> {
	const grants = grantRows.safeParse(data['grants'] ?? [])
	const prices = priceRows.safeParse(data['prices'] ?? [])
	const types = grants.success ? grants.data.map((row) => row.type) : []
	const currencies = prices.success ? prices.data.map((row) => normalizeCurrency(row.currency)) : []
	const parsed = parseCreditPack(catalog, {
		key: data['key'],
		label: data['label'],
		price: data['price'],
		grants: Object.fromEntries(
			(grants.success ? grants.data : []).map((row) => [row.type, row.credits]),
		),
		...(typeof data['sortOrder'] === 'number' ? { sortOrder: data['sortOrder'] } : {}),
		// Admins may type `EUR`; billing stores currencies in lower case.
		...(prices.success && prices.data.length > 0
			? {
					prices: Object.fromEntries(
						prices.data.map((row) => [normalizeCurrency(row.currency), row.amount]),
					),
				}
			: {}),
	})
	const problems = [
		...(grants.success ? [] : ['grants: each row needs a credit type and an amount']),
		...(prices.success ? [] : ['prices: each row needs a currency and an amount']),
		...repeatedIn(types).map((type) => `${type} is granted twice`),
		...repeatedIn(currencies).map((currency) => `${currency} is priced twice`),
		...(parsed.ok ? [] : [parsed.error.message]),
	]
	return problems.length === 0
		? parsed
		: err({ code: 'INVALID_PACK', message: problems.join('; ') })
}

/** @description Whether product code owns the pack with this key. */
function isCodePack(catalog: BillingCatalog, key: unknown): boolean {
	return typeof key === 'string' && Object.hasOwn(catalog.creditPacks, key)
}

/** @description The admin list's note naming the packs code owns, which the list does not show. */
function codePacksNote(catalog: BillingCatalog): string | undefined {
	const keys = Object.keys(catalog.creditPacks)
	return keys.length === 0
		? undefined
		: `Packs defined in code are also on sale and change only in code: ${keys.join(', ')}.`
}

/**
 * @description Admins create, edit and archive the packs code does not own. Every save of an active
 * pack is checked against the catalog; archiving always succeeds, so a pack a catalog change made
 * unsellable can be retired. A key code owns cannot be used. Versions keep each pack's history,
 * since prices change outside code review.
 */
export function creditPacksCollection(
	catalog: BillingCatalog,
	ports: CollectionPorts,
): CollectionConfig {
	const further = catalog.currencies.filter((currency) => currency !== catalog.currency)
	const note = codePacksNote(catalog)
	const typeChoices = Object.entries(catalog.creditTypes)
		.map(([key, type]) => `${key} (${type.label})`)
		.join(', ')
	return {
		slug: ports.slugs.creditPacks,
		labels: { singular: 'Credit pack', plural: 'Credit packs' },
		access: {
			create: accessFrom(ports.access.catalog),
			delete: () => false,
			read: accessFrom(ports.access.read),
			update: accessFrom(ports.access.catalog),
		},
		admin: {
			group: ports.group,
			useAsTitle: 'label',
			defaultColumns: ['label', 'key', 'price', 'active', 'sortOrder'],
			...(note === undefined ? {} : { description: note }),
		},
		defaultSort: 'sortOrder',
		hooks: {
			beforeChange: [
				({ data, operation, originalDoc }) => {
					// An update carries only the changed fields; check the pack it leaves behind.
					const current = packDocument.parse(originalDoc ?? {})
					const merged = { ...current, ...packDocument.parse(data) }
					// Field access hides the key from admins; this also holds for trusted server writes.
					if (operation === 'update' && merged['key'] !== current['key']) {
						throw new APIError('A pack’s key cannot change.', 400)
					}
					// Archiving a saved pack always succeeds; a new pack is checked even when archived.
					const isArchiving = operation === 'update' && merged['active'] === false
					if (!isArchiving && isCodePack(catalog, merged['key'])) {
						throw new APIError(
							`The key ${String(merged['key'])} belongs to a pack defined in code.`,
							400,
						)
					}
					const pack = isArchiving ? undefined : storedPack(catalog, merged)
					if (pack?.ok === false) {
						throw new APIError(`This pack cannot be sold: ${pack.error.message}.`, 400)
					}
					return data
				},
			],
		},
		fields: [
			{
				name: 'key',
				type: 'text',
				required: true,
				unique: true,
				// Payments and Checkout sessions name the pack by key, so it is fixed once created.
				access: { update: () => false },
				admin: { description: 'Lower snake case, such as starter_pack. It cannot change later.' },
			},
			{ name: 'label', type: 'text', required: true },
			{
				name: 'grants',
				label: 'Credits',
				type: 'array',
				required: true,
				minRows: 1,
				defaultValue: [{ type: catalog.defaultCreditType }],
				admin: {
					description:
						'One line per credit type the pack issues, such as paid credits plus a bonus. Each type keeps its own spend order and expiry.',
				},
				fields: [
					{
						name: 'type',
						// Text, not a select: the options come from the product's catalog, so a select
						// Would type the product's schema in a way this lib cannot write. The save hook
						// Refuses a type the catalog does not issue.
						type: 'text',
						required: true,
						admin: { description: `One of: ${typeChoices}.` },
					},
					{ name: 'credits', type: 'number', required: true },
				],
			},
			{
				name: 'price',
				type: 'number',
				required: true,
				admin: {
					description: `In ${catalog.currency.toUpperCase()} minor units, such as cents.`,
				},
			},
			{
				name: 'prices',
				type: 'array',
				admin: {
					condition: () => further.length > 0,
					...(further.length > 0
						? {
								description: `Optional price points in ${further.join(', ').toUpperCase()}, in minor units.`,
							}
						: {}),
				},
				fields: [
					{ name: 'currency', type: 'text', required: true },
					{ name: 'amount', type: 'number', required: true },
				],
			},
			{
				name: 'active',
				type: 'checkbox',
				defaultValue: true,
				admin: {
					description: 'Untick to archive: the pack stops selling and past payments keep it.',
				},
			},
			{ name: 'sortOrder', type: 'number', defaultValue: 0, index: true },
		],
		versions: true,
	}
}

/**
 * @description The stored packs matching `where` that code does not own; a pack the catalog rejects
 * is logged and skipped.
 */
async function findStoredPacks(
	payload: Payload,
	catalog: BillingCatalog,
	where: Where,
): Promise<readonly CreditPack[]> {
	const codeKeys = Object.keys(catalog.creditPacks)
	const found = await payload.find({
		collection: slugsOf(payload).creditPacks,
		depth: 0,
		limit: MAX_PACKS,
		overrideAccess: true,
		sort: ['sortOrder', 'key'],
		where: codeKeys.length === 0 ? where : { and: [where, { key: { not_in: codeKeys } }] },
	})
	if (found.hasNextPage) {
		payload.logger.error({ msg: `Only the first ${String(MAX_PACKS)} credit packs are read` })
	}
	return found.docs.flatMap((document) => {
		const stored = packDocument.parse(document)
		const parsed = storedPack(catalog, stored)
		if (parsed.ok) {
			return [parsed.value]
		}
		// Saved before a catalog change it no longer fits; an admin fixes or archives it.
		payload.logger.error({
			msg: 'Credit pack skipped: it no longer fits the billing catalog',
			pack: stored['key'],
		})
		return []
	})
}

/** @description Stored packs that are not archived. */
export const onSale: Where = { active: { equals: true } }

/** @description Storefront order: lowest `sortOrder` first, then by key. */
function byPosition(left: CreditPack, right: CreditPack): number {
	if (left.sortOrder !== right.sortOrder) {
		return left.sortOrder - right.sortOrder
	}
	return left.key < right.key ? -1 : 1
}

/** @description The packs on sale, code-owned and active stored ones, in storefront order. */
export async function packsOnSale(
	payload: Payload,
	catalog: BillingCatalog,
): Promise<readonly CreditPack[]> {
	const stored = await findStoredPacks(payload, catalog, onSale)
	return [...Object.values(catalog.creditPacks), ...stored].toSorted(byPosition)
}

/** @description The pack on sale with this key: code's when code owns it, else an active stored one. */
export async function packOnSale(
	payload: Payload,
	catalog: BillingCatalog,
	key: string,
): Promise<CreditPack | undefined> {
	if (isCodePack(catalog, key)) {
		return catalog.creditPacks[key]
	}
	const [pack] = await findStoredPacks(payload, catalog, {
		and: [{ key: { equals: key } }, onSale],
	})
	return pack
}
