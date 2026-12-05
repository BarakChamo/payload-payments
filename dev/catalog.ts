/**
 * @description The dev app's catalog: credits sold in packs, a metered export priced in credits, and
 * a free and a pro plan. It is the smallest catalog that shows every part of the admin.
 */

import { defineBilling } from 'payload-payments'
import type { CreditPackInput } from 'payload-payments'

/** @description Credits that never expire, and bonus credits spent first that expire in 30 days. */
export const catalog = defineBilling({
	accounts: ['personal', 'team'],
	id: 'credits',
	currency: 'usd',
	creditTypes: {
		paid: { label: 'Credits', priority: 2 },
		bonus: { label: 'Bonus credits', priority: 1, expiresAfterDays: 30 },
	},
	bonusCreditType: 'bonus',
	integerCredits: true,
	reasons: { welcome: 'Welcome bonus' },
	features: { exports: 'High-resolution exports' },
	meters: { export: { credits: 5, label: 'Exports', unit: 'export' } },
	plans: {
		free: { label: 'Free', grants: { credits: 0 }, limits: {} },
		pro: {
			label: 'Pro',
			price: { monthly: 1500 },
			features: ['exports'],
			grants: { credits: 500 },
			limits: {},
		},
	},
})

/** @description The packs seeded on first boot; staff edit them in the admin afterwards. */
export const seedPacks: readonly CreditPackInput[] = [
	{ key: 'starter', label: '100 credits', price: 500, credits: 100, bonus: 10 },
	{ key: 'studio', label: '1,000 credits', price: 3900, credits: 1000 },
]
