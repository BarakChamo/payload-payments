/**
 * @description An account's customer at each payment or subscription provider, recorded by billing
 * so providers need nothing from the host's account collection. A provider looks its customer up
 * before charging and records the one it creates; webhooks map a customer back to its account.
 */

import type { CollectionConfig, Payload } from 'payload'
import { z } from 'zod'

import { accountRef, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'
import { keyOf, providerRecords, relationId } from './subscription-records.js'
import { writesOf } from './writes.js'

const customerRow = z.object({ account: relationId, reference: z.string() })

/** @description Provider customers: one reference per account and provider. */
export function customersCollection(ports: CollectionPorts): CollectionConfig {
	return {
		slug: ports.slugs.customers,
		admin: { group: ports.group, useAsTitle: 'reference', defaultColumns: ['account', 'provider'] },
		...providerRecords(ports),
		fields: [
			{ name: 'key', type: 'text', unique: true, required: true, admin: { hidden: true } },
			{ name: 'account', type: 'relationship', relationTo: ports.accountsSlug, required: true },
			{ name: 'provider', type: 'text', required: true, index: true },
			{ name: 'reference', type: 'text', required: true, index: true },
		],
	}
}

/** @description The account's customer reference at a provider, if it has one. */
export async function customerRefOf(
	payload: Payload,
	provider: string,
	accountId: string,
): Promise<string | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).customers,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { and: [{ provider: { equals: provider } }, { account: { equals: accountId } }] },
	})
	return found.docs[0] === undefined ? undefined : customerRow.parse(found.docs[0]).reference
}

/** @description The account a provider's customer belongs to, if billing created it. */
export async function accountOfCustomer(
	payload: Payload,
	provider: string,
	reference: string,
): Promise<string | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).customers,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { key: { equals: keyOf(provider, reference) } },
	})
	return found.docs[0] === undefined ? undefined : customerRow.parse(found.docs[0]).account
}

/**
 * @description Records the account's customer at a provider. A second customer for the same account
 * and provider is refused by the caller's lookup first; the unique key makes a replay harmless.
 */
export async function saveCustomerRef(
	payload: Payload,
	provider: string,
	accountId: string,
	reference: string,
): Promise<void> {
	const key = keyOf(provider, reference)
	try {
		await writesOf(payload).create({
			collection: slugsOf(payload).customers,
			data: { key, account: accountRef(payload, accountId), provider, reference },
			overrideAccess: true,
		})
	} catch (error) {
		if ((await accountOfCustomer(payload, provider, reference)) === undefined) {
			throw error
		}
	}
}
