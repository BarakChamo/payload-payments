/**
 * @description Proves the credit packs admins manage: what an admin saves goes on sale in the
 * snapshot's order with one lot per credit type it grants, saves the catalog cannot sell are
 * refused, only admins edit, keys never change, and archived packs stop selling but stay findable.
 * Code-owned packs and the boot seed are in `pack-sources.integration.test.ts`.
 */

import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootCredits } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'

const PACKS = 'billing-credit-packs'
const grantLine = z.object({ type: z.string(), credits: z.number() })
const listedPack = z.object({
	key: z.string(),
	credits: z.number(),
	grants: z.array(grantLine),
})
const catalogBody = z.object({ creditPacks: z.array(listedPack) })

let harness: CreditsHarness
let payload: Payload

beforeAll(async () => {
	harness = await bootCredits()
	payload = harness.payload
})

afterAll(async () => {
	await payload.destroy()
})

/** @description The packs the public catalog lists, in order. */
async function onSale() {
	const response = await harness.call('/billing/catalog')
	return catalogBody.parse(response.body).creditPacks
}

/** @description Each listed pack as its key and its lots, type by type. */
const lotsOf = (listed: Awaited<ReturnType<typeof onSale>>) =>
	listed.map((pack) => [pack.key, pack.grants.map((grant) => [grant.type, grant.credits])])

/** @description A pack's grant rows as the admin UI saves them. */
const lines = (grants: Record<string, number>) =>
	Object.entries(grants).map(([type, credits]) => ({ type, credits }))

/** @description Creates a pack as the staff admin, through access control and the save hook. */
async function adminCreates(data: Record<string, unknown>) {
	return payload.create({
		collection: PACKS,
		data,
		overrideAccess: false,
		user: await harness.staffUser(),
	})
}

describe('credit packs', () => {
	it('should sell the seeded packs, paid and bonus credits by type', async () => {
		// Given: a boot that seeded 100 + 20 bonus coins and a 500-coin chest
		// When: the public catalog is read
		const listed = await onSale()
		// Then: both are on sale in seed order, the bonus issued as its own type
		expect(listed.map((pack) => [pack.key, pack.credits])).toStrictEqual([
			['coins', 120],
			['chest', 500],
		])
		expect(lotsOf(listed)).toStrictEqual([
			[
				'coins',
				[
					['paid', 100],
					['bonus', 20],
				],
			],
			['chest', [['paid', 500]]],
		])
	})

	it('should put a pack an admin creates on sale in the order they set', async () => {
		// Given: an admin creating a 10 + 5 bonus pouch sorted first
		await adminCreates({
			key: 'pouch',
			label: 'Pouch',
			grants: lines({ paid: 10, bonus: 5 }),
			price: 99,
			sortOrder: -1,
		})
		// When: the catalog is read
		const listed = await onSale()
		// Then: the pouch leads it, with both its lots
		expect(lotsOf(listed)[0]).toStrictEqual([
			'pouch',
			[
				['paid', 10],
				['bonus', 5],
			],
		])
		expect(listed.map((pack) => pack.key)).toStrictEqual(['pouch', 'coins', 'chest'])
	})

	it('should refuse a credit type granted twice or one the catalog does not issue', async () => {
		// Given: grant rows repeating paid coins and naming an unknown type
		const rows = [...lines({ paid: 10 }), ...lines({ paid: 5, gems: 1 })]
		// When: an admin saves them
		const saving = adminCreates({ key: 'twice', label: 'Twice', grants: rows, price: 99 })
		// Then: the save names both problems
		await expect(saving).rejects.toThrow('paid is granted twice')
		await expect(saving).rejects.toThrow('gems is not a credit type of this catalog')
	})

	it('should refuse a pack the catalog cannot sell, naming every problem', async () => {
		// Given: a whole-credit catalog selling USD, NGN and GHS
		// When: an admin saves 2.5 credits priced in EUR
		const saving = adminCreates({
			key: 'odd',
			label: 'Odd',
			grants: lines({ paid: 2.5 }),
			price: 100,
			prices: [{ currency: 'eur', amount: 90 }],
		})
		// Then: the save is refused with both problems
		await expect(saving).rejects.toThrow(
			'This pack cannot be sold: eur is not a currency of this catalog; this catalog uses whole credits.',
		)
	})

	it('should let only admins create packs', async () => {
		// Given: a signed-in person who is not staff
		const buyer = await harness.person('pack-buyer')
		const user = await payload.findByID({
			collection: 'users',
			id: buyer.userId,
			overrideAccess: true,
		})
		// When: they try to create a pack
		const creating = payload.create({
			collection: PACKS,
			data: { key: 'free_coins', label: 'Free coins', grants: lines({ paid: 1000 }), price: 1 },
			overrideAccess: false,
			user: { ...user, collection: 'users' },
		})
		// Then: access control refuses them
		await expect(creating).rejects.toThrow('You are not allowed to perform this action.')
	})

	it('should keep a pack’s key once created', async () => {
		// Given: an admin's pack
		const created = await adminCreates({
			key: 'sack',
			label: 'Sack',
			grants: lines({ paid: 50 }),
			price: 300,
		})
		// When: an admin edits its key and label
		const updated = await payload.update({
			collection: PACKS,
			id: created.id,
			data: { key: 'renamed', label: 'Big sack' },
			overrideAccess: false,
			user: await harness.staffUser(),
		})
		// Then: the label changes and the key does not
		expect([updated['key'], updated['label']]).toStrictEqual(['sack', 'Big sack'])
	})

	it('should refuse a key change from trusted server code too', async () => {
		// Given: an admin's pack
		const created = await adminCreates({
			key: 'crate',
			label: 'Crate',
			grants: lines({ paid: 60 }),
			price: 350,
		})
		// When: server code renames its key, bypassing access control
		const renaming = payload.update({
			collection: PACKS,
			id: created.id,
			data: { key: 'box' },
			overrideAccess: true,
		})
		// Then: the save is refused
		await expect(renaming).rejects.toThrow('A pack’s key cannot change.')
	})

	it('should refuse an edit that leaves the pack unsellable', async () => {
		// Given: an admin's whole-credit pack
		const created = await adminCreates({
			key: 'tin',
			label: 'Tin',
			grants: lines({ paid: 30 }),
			price: 150,
		})
		// When: an admin changes only its credits to 2.5
		const editing = payload.update({
			collection: PACKS,
			id: created.id,
			data: { grants: lines({ paid: 2.5 }) },
			overrideAccess: false,
			user: await harness.staffUser(),
		})
		// Then: the merged pack is checked and refused
		await expect(editing).rejects.toThrow('this catalog uses whole credits')
	})

	it('should let staff who are not admins read packs but not edit them', async () => {
		// Given: the service account, which is staff but not an admin
		const service = await payload.findByID({
			collection: 'users',
			id: harness.service.userId,
			overrideAccess: true,
		})
		const user = { ...service, collection: 'users' as const }
		// When: it reads packs and tries to relabel one
		const read = await payload.find({ collection: PACKS, overrideAccess: false, user })
		const editing = payload.update({
			collection: PACKS,
			where: { key: { equals: 'coins' } },
			data: { label: 'Cheap coins' },
			overrideAccess: false,
			user,
		})
		// Then: it reads them, and the edit is refused
		expect(read.totalDocs).toBeGreaterThan(0)
		await expect(editing).rejects.toThrow('You are not allowed to perform this action.')
	})

	it('should check a pack created already archived', async () => {
		// Given: an admin preparing an unticked pack with a key that is not lower snake case
		// When: they save it
		const saving = adminCreates({
			key: 'Summer Sale',
			label: 'Summer sale',
			grants: lines({ paid: 100 }),
			price: 400,
			active: false,
		})
		// Then: it is refused, since its key could never be fixed later
		await expect(saving).rejects.toThrow('keys are lower snake case')
	})

	it('should archive a pack a catalog change made unsellable', async () => {
		// Given: a stored pack that no longer fits, written past the save check as an old row would be
		const written: unknown = await payload.db.create({
			collection: PACKS,
			data: {
				key: 'stale',
				label: 'Stale',
				// A raw write skips Payload's hooks, so array rows need their own ids.
				grants: [{ id: crypto.randomUUID(), type: 'paid', credits: 1.5 }],
				price: 100,
				active: true,
			},
		})
		const stale = z.object({ id: z.union([z.string(), z.number()]) }).parse(written)
		// When: an admin archives it
		const archived = await payload.update({
			collection: PACKS,
			id: stale.id,
			data: { active: false },
			overrideAccess: false,
			user: await harness.staffUser(),
		})
		// Then: archiving succeeds without fixing the pack
		expect(archived['active']).toBe(false)
	})

	it('should stop selling an archived pack', async () => {
		// Given: a pack an admin then archives
		const created = await adminCreates({
			key: 'retired',
			label: 'Retired',
			grants: lines({ paid: 40 }),
			price: 200,
		})
		await payload.update({
			collection: PACKS,
			id: created.id,
			data: { active: false },
			overrideAccess: true,
		})
		// When: it is listed and sold
		const buyer = await harness.person('late-buyer')
		const sold = await harness.call('/billing/payments', {
			headers: harness.staff.headers,
			body: { accountId: buyer.account, pack: 'retired', key: 'retired-sale' },
		})
		const listed = await onSale()
		// Then: it is off sale and a sale is refused
		expect(listed.map((pack) => pack.key)).not.toContain('retired')
		expect(sold).toMatchObject({ status: 400, body: { error: { code: 'UNKNOWN_PACK' } } })
	})
})
