/**
 * @description Proves where packs on sale come from and what they may issue: packs product code
 * owns sell beside stored ones in one storefront order with any mix of credit types, keep their
 * keys from admins and seeds, and win over a stored pack holding their key; an admin pack may issue
 * any credit type alone; the boot seed only fills gaps; and a stored pack a catalog change no
 * longer fits is skipped and logged.
 */

import { invariant } from '@tenets/invariant'
import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineBilling, parseCreditPack } from '../index.js'
import type { CreditPackInput } from '../index.js'
import { bootCredits, catalog, packs, testPayload } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { reportShadowedPacks, seedCreditPacks } from './pack-seed.js'
import { packsOnSale } from './packs.js'

const PACKS = 'billing-credit-packs'

/** @description The coin catalog plus gems, owning a starter pack and a coins-and-gems vault. */
const owning = defineBilling({
	...catalog,
	creditTypes: { ...catalog.creditTypes, gems: { label: 'Gems', priority: 3 } },
	creditPacks: {
		starter: { label: 'Starter', credits: 50, price: 199, sortOrder: -5 },
		vault: { label: 'Vault', grants: { paid: 1000, gems: 10 }, price: 4999, sortOrder: 5 },
	},
})

const grantLine = z.object({ type: z.string(), label: z.string(), credits: z.number() })
const listedPack = z.object({
	key: z.string(),
	label: z.string(),
	credits: z.number(),
	grants: z.array(grantLine),
})
const catalogBody = z.object({ creditPacks: z.array(listedPack) })
const storedPacks = z.array(z.object({ key: z.string(), label: z.string() }))

let harness: CreditsHarness
let payload: Payload

beforeAll(async () => {
	harness = await bootCredits(owning)
	payload = harness.payload
})

afterAll(async () => {
	await payload.destroy()
})

async function onSale() {
	const response = await harness.call('/billing/catalog')
	return catalogBody.parse(response.body).creditPacks
}

/** @description Seed inputs parsed as the config build parses them. */
function parsedSeeds(inputs: readonly CreditPackInput[]) {
	return inputs.map((pack, index) => {
		const parsed = parseCreditPack(owning, { sortOrder: index, ...pack })
		invariant(parsed.ok, `Seed pack ${pack.key} parses.`)
		return parsed.value
	})
}

describe('code-owned packs', () => {
	it('should sell code packs beside stored ones in one storefront order', async () => {
		// Given: code packs at positions -5 and 5, and seeded packs at 0 and 1
		// When: the public catalog is read
		const listed = await onSale()
		// Then: all four sell in position order, the vault listing each lot with its type's label
		expect(listed.map((pack) => pack.key)).toStrictEqual(['starter', 'coins', 'chest', 'vault'])
		expect(listed.at(-1)).toMatchObject({
			credits: 1010,
			grants: [
				{ type: 'paid', label: 'Coins', credits: 1000 },
				{ type: 'gems', label: 'Gems', credits: 10 },
			],
		})
	})

	it('should issue one lot per credit type a code pack grants', async () => {
		// Given: a buyer
		const buyer = await harness.person('vault-buyer')
		// When: staff record their paid vault
		await harness.recordPack(buyer.account, 'vault')
		// Then: they hold 1,000 coins and 10 gems as separate types
		const account = await buyer.current()
		const held = account.balances.map((balance) => [balance.type, balance.credits])
		expect(held).toStrictEqual(
			expect.arrayContaining([
				['paid', 1000],
				['gems', 10],
			]),
		)
	})

	it('should refuse an admin pack that takes a code pack’s key', async () => {
		// Given: an admin
		const user = await harness.staffUser()
		// When: they create a pack keyed vault
		const creating = payload.create({
			collection: PACKS,
			data: { key: 'vault', label: 'Fake vault', grants: [{ type: 'paid', credits: 1 }], price: 1 },
			overrideAccess: false,
			user,
		})
		// Then: the key is reserved for code
		await expect(creating).rejects.toThrow('The key vault belongs to a pack defined in code.')
	})

	it('should sell code’s pack over a stored one with its key, log it, and let an admin archive it', async () => {
		// Given: a stored starter pack, written before code took the key
		const written: unknown = await payload.db.create({
			collection: PACKS,
			data: {
				key: 'starter',
				label: 'Old starter',
				// A raw write skips Payload's hooks, so array rows need their own ids.
				grants: [{ id: crypto.randomUUID(), type: 'paid', credits: 5 }],
				price: 1,
				active: true,
			},
		})
		const stored = z.object({ id: z.union([z.string(), z.number()]) }).parse(written)
		const logged = vi.spyOn(payload.logger, 'error')
		// When: a boot reports shadowed packs, the catalog is read and an admin archives the old row
		await reportShadowedPacks(payload, owning)
		const listed = await onSale()
		const archived = await payload.update({
			collection: PACKS,
			id: stored.id,
			data: { active: false },
			overrideAccess: false,
			user: await harness.staffUser(),
		})
		// Then: code's starter sells once, the stored one is named in the log, and archiving works
		expect(listed.filter((pack) => pack.key === 'starter')).toMatchObject([{ label: 'Starter' }])
		expect(logged).toHaveBeenCalledWith(expect.objectContaining({ pack: 'starter' }))
		expect(archived['active']).toBe(false)
	})
})

describe('admin packs of any credit mix', () => {
	it('should sell bonus credits alone, issued with the bonus type’s expiry', async () => {
		// Given: an admin creating a promotional pack of bonus coins only
		await payload.create({
			collection: PACKS,
			data: { key: 'promo', label: 'Promo', grants: [{ type: 'bonus', credits: 40 }], price: 99 },
			overrideAccess: false,
			user: await harness.staffUser(),
		})
		// When: a buyer is credited with it
		const buyer = await harness.person('promo-buyer')
		await harness.recordPack(buyer.account, 'promo')
		const account = await buyer.current()
		// Then: one lot of the bonus type is issued, with that type's expiry, and no paid coins
		const paid = account.balances.filter((balance) => balance.type === 'paid')
		expect(account.balances.find((balance) => balance.type === 'bonus')).toMatchObject({
			credits: 40,
			nextExpiry: { credits: 40 },
		})
		expect(paid.reduce((total, balance) => total + balance.credits, 0)).toBe(0)
	})
})

describe('seedCreditPacks', () => {
	it('should create only missing packs, once, and leave edited packs alone', async () => {
		// Given: an admin relabelled a seeded pack, and the seed gains a new pack
		await payload.update({
			collection: PACKS,
			where: { key: { equals: 'chest' } },
			data: { label: 'Treasure chest' },
			overrideAccess: true,
		})
		const seed = parsedSeeds([...packs, { key: 'gift', label: 'Gift', credits: 5, price: 50 }])
		// When: two boots seed at the same moment
		await Promise.all([
			seedCreditPacks(payload, owning, seed),
			seedCreditPacks(payload, owning, seed),
		])
		// Then: the new pack exists once and the edit survives
		const found = await payload.find({ collection: PACKS, overrideAccess: true, limit: 100 })
		const stored = storedPacks.parse(found.docs)
		expect(stored.filter((pack) => pack.key === 'gift')).toHaveLength(1)
		expect(stored.find((pack) => pack.key === 'chest')?.label).toBe('Treasure chest')
	})

	it('should refuse a seed pack the catalog cannot sell when the config is built', async () => {
		// Given: a whole-credit catalog and a seed pack of 2.5 credits
		const odd = [{ key: 'odd', label: 'Odd', credits: 2.5, price: 100 }]
		// When: a runtime is built with it
		const booting = testPayload(catalog, { seedPacks: odd })
		// Then: it fails before booting, naming the pack and the rule
		await expect(booting).rejects.toThrow(
			'Seed pack odd does not fit the billing catalog: this catalog uses whole credits',
		)
	})

	it('should refuse a seed list that repeats a key when the config is built', async () => {
		// Given: two seed packs sharing a key
		const repeated = [...packs, { key: 'coins', label: 'Coins again', credits: 1, price: 1 }]
		// When: a runtime is built with them
		const booting = testPayload(catalog, { seedPacks: repeated })
		// Then: it fails before booting
		await expect(booting).rejects.toThrow('Each seed pack has its own key.')
	})

	it('should refuse a seed pack that takes a code pack’s key when the config is built', async () => {
		// Given: a seed pack keyed like the catalog's code-owned vault
		const taken = [{ key: 'vault', label: 'Seeded vault', credits: 1, price: 1 }]
		// When: a runtime is built with it
		const booting = testPayload(owning, { seedPacks: taken })
		// Then: it fails before booting, naming the pack
		await expect(booting).rejects.toThrow(
			"Seed pack vault takes a key the billing catalog's code packs own.",
		)
	})
})

describe('packsOnSale', () => {
	it('should skip and log a stored pack that no longer fits the catalog', async () => {
		// Given: the same packs read under a catalog that no longer issues bonus coins
		const { bonusCreditType: _bonus, creditPacks: _code, ...rest } = catalog
		const plain = defineBilling({ ...rest, creditTypes: { paid: { label: 'Coins', priority: 2 } } })
		const logged = vi.spyOn(payload.logger, 'error')
		// When: the packs on sale are read
		const sold = await packsOnSale(payload, plain)
		const keys = sold.map((pack) => pack.key)
		// Then: the bonus pack is skipped and named in the log, and the rest still sell
		expect(keys).not.toContain('coins')
		expect(keys).toContain('chest')
		expect(logged).toHaveBeenCalledWith(expect.objectContaining({ pack: 'coins' }))
	})
})
