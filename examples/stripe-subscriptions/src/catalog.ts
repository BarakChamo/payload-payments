/**
 * @description The Stripe example's catalog: a free plan and a Pro plan billed monthly or yearly,
 * renders that spend credits and bill overage on Pro, and a credit pack sold by card. `sync.ts`
 * creates the matching Stripe products, prices and meter; packs need nothing in Stripe, because
 * their checkout charges the quote inline.
 */

import { defineBilling } from 'payload-payments'

export const catalog = defineBilling({
	id: 'stripe_example',
	accounts: ['personal'],
	currency: 'usd',
	features: { hd: 'HD renders' },
	meters: {
		render: { credits: 1, label: 'Renders', unit: 'render', overage: { unitAmount: 5 } },
	},
	plans: {
		free: { label: 'Free', grants: { credits: 5 }, limits: {} },
		pro: {
			label: 'Pro',
			price: { monthly: 1500, annual: 15_000 },
			features: ['hd'],
			grants: { credits: 500 },
			limits: {},
		},
	},
	creditPacks: { boost: { label: 'Boost', price: 100, credits: 20 } },
})
