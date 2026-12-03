/**
 * @description Shared fixtures for the ledger fold tests: a catalog with paid and expiring bonus
 * credit types, a plain catalog with the implicit type, and ledger entries with neutral defaults.
 */

import { defineBilling } from './catalog.js'
import type { LedgerEntry } from './ledger-types.js'

/** @description Paid credits never expire; bonus credits expire after 30 days and spend first. */
export const catalog = defineBilling({
	accounts: ['personal'],
	creditTypes: {
		paid: { label: 'Coins', priority: 2 },
		bonus: { label: 'Bonus coins', priority: 1, expiresAfterDays: 30 },
	},
	currency: 'usd',
	id: 'ledger',
	meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
	plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
})

/** @description A catalog with only the implicit credit type. */
export const plain = defineBilling({
	accounts: ['personal'],
	currency: 'usd',
	id: 'plain',
	meters: { render: { credits: 1, label: 'Renders', unit: 'video' } },
	plans: { free: { grants: { credits: 0 }, label: 'Free', limits: {} } },
})

/** @description Noon UTC on the `n`th of November 2026. */
export const day = (n: number) => new Date(Date.UTC(2026, 10, n, 12))

/** @description A ledger entry with neutral defaults; tests override what they exercise. */
export function entry(
	overrides: Partial<LedgerEntry> & Pick<LedgerEntry, 'key' | 'sequence' | 'kind'>,
) {
	return {
		createdAt: day(1),
		quantity: 0,
		included: 0,
		periodCredits: 0,
		purchasedCredits: 0,
		overage: 0,
		credits: 0,
		debt: 0,
		...overrides,
	} satisfies LedgerEntry
}

/** @description A 100 paid + 20 bonus pack; the bonus expires on the 31st. */
export const packEntry = (sequence: number, key: string, payment?: string) =>
	entry({
		key,
		sequence,
		kind: 'purchase',
		credits: 120,
		payment,
		lots: [
			{ type: 'paid', credits: 100 },
			{ type: 'bonus', credits: 20, expiresAt: day(31) },
		],
	})
