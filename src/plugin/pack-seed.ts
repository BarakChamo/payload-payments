/**
 * @description What a boot does for credit packs: checks a product's admin-managed starter packs
 * when the config is built, creates them once, and logs stored packs whose keys product code now
 * owns. Safe to run from concurrent boots.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { z } from 'zod'

import { parseCreditPack } from '../index.js'
import type { BillingCatalog, CreditPack, CreditPackInput } from '../index.js'
import { onSale } from './packs.js'
import { slugsOf } from './ports.js'
import { isTransientConflict } from './write-conflicts.js'

const packKey = z.object({ key: z.string() })

async function keyExists(payload: Payload, key: string): Promise<boolean> {
	const found = await payload.count({
		collection: slugsOf(payload).creditPacks,
		overrideAccess: true,
		where: { key: { equals: key } },
	})
	return found.totalDocs > 0
}

/** @description Tries at a seed pack a concurrent boot is writing before giving up. */
const SEED_ATTEMPTS = 8

/** @description Creates one parsed seed pack unless its key is taken, tolerating a concurrent boot. */
async function seedPack(payload: Payload, catalog: BillingCatalog, pack: CreditPack) {
	for (let attempt = 0; attempt < SEED_ATTEMPTS; attempt += 1) {
		if (await keyExists(payload, pack.key)) {
			return
		}
		try {
			await payload.create({
				collection: slugsOf(payload).creditPacks,
				overrideAccess: true,
				data: {
					key: pack.key,
					label: pack.label,
					price: pack.price,
					grants: Object.entries(pack.grants).map(([type, credits]) => ({ type, credits })),
					// The primary price is `price`; rows hold only the further currencies.
					prices: Object.entries(pack.prices)
						.filter(([currency]) => currency !== catalog.currency)
						.map(([currency, amount]) => ({ currency, amount })),
					sortOrder: pack.sortOrder,
				},
			})
			return
		} catch (error) {
			// Another boot is writing the same pack: retry until its row is visible. Anything else is real.
			if (!isTransientConflict(error) && !(await keyExists(payload, pack.key))) {
				throw error
			}
		}
	}
	invariant(await keyExists(payload, pack.key), `Seed pack ${pack.key} stayed contended`)
}

/**
 * @description Creates each seed pack whose key no stored pack holds yet. Packs that exist,
 * archived or edited, are left alone, so a boot never undoes an admin's change; adding a pack to
 * the seed list sells it after the next boot. Safe to run from concurrent boots. Seed packs are
 * parsed when the config is built, which also keeps them off the keys code owns.
 */
export async function seedCreditPacks(
	payload: Payload,
	catalog: BillingCatalog,
	packs: readonly CreditPack[],
): Promise<void> {
	// Bounded by the product's seed list.
	for (const pack of packs) {
		await seedPack(payload, catalog, pack)
	}
}

/**
 * @description Logs each stored pack whose key product code now owns: code wins, so the stored pack
 * no longer sells, and an operator archives it. Runs once per boot.
 */
export async function reportShadowedPacks(
	payload: Payload,
	catalog: BillingCatalog,
): Promise<void> {
	const codeKeys = Object.keys(catalog.creditPacks)
	if (codeKeys.length === 0) {
		return
	}
	const shadowed = await payload.find({
		collection: slugsOf(payload).creditPacks,
		depth: 0,
		limit: codeKeys.length,
		overrideAccess: true,
		where: { and: [{ key: { in: codeKeys } }, onSale] },
	})
	for (const document of shadowed.docs) {
		payload.logger.error({
			msg: 'Credit pack shadowed: product code defines a pack with this key, which sells instead',
			pack: packKey.safeParse(document).data?.key,
		})
	}
}

/**
 * @description The seed packs parsed against the catalog; a seed's position in the list is its
 * default storefront position.
 *
 * @throws { InvariantError } When a seed pack does not fit the catalog, repeats a key, or takes a
 *   key product code owns.
 */
function parsedSeedPacks(
	billing: BillingCatalog,
	seedPacks: readonly CreditPackInput[],
): readonly CreditPack[] {
	const keys = seedPacks.map((pack) => pack.key)
	invariant(new Set(keys).size === keys.length, 'Each seed pack has its own key.')
	return seedPacks.map((pack, index) => {
		const parsed = parseCreditPack(billing, { sortOrder: index, ...pack })
		invariant(
			parsed.ok,
			`Seed pack ${pack.key} does not fit the billing catalog: ${parsed.ok ? '' : parsed.error.message}`,
		)
		invariant(
			!Object.hasOwn(billing.creditPacks, pack.key),
			`Seed pack ${pack.key} takes a key the billing catalog's code packs own.`,
		)
		return parsed.value
	})
}

/**
 * @description Checks a product's seed packs when the config is built, and returns what each boot
 * then does for packs: create missing seed packs, and log stored packs code now shadows.
 *
 * @throws { InvariantError } When a seed pack does not fit the catalog, repeats a key, or takes a
 *   key product code owns.
 */
export function creditPackBoot(
	billing: BillingCatalog,
	seedPacks: readonly CreditPackInput[],
): (payload: Payload) => Promise<void> {
	const packs = parsedSeedPacks(billing, seedPacks)
	return async (payload) => {
		await seedCreditPacks(payload, billing, packs)
		await reportShadowedPacks(payload, billing)
	}
}
