/**
 * @description The example's billing catalog: personal accounts on a free plan that includes 10
 * credits a period, two meters that spend credits, and two credit packs owned by code. Everything
 * billing sells or charges is declared here; the plugin builds its collections and routes from it.
 */

import { defineBilling } from 'payload-payments'

export const catalog = defineBilling({
	id: 'credits_example',
	accounts: ['personal'],
	currency: 'usd',
	meters: {
		// One credit per API call, five per export.
		api_call: { credits: 1, label: 'API calls', unit: 'call' },
		export: { credits: 5, label: 'Exports', unit: 'export' },
	},
	plans: {
		free: { label: 'Free', grants: { credits: 10 }, limits: {} },
	},
	creditPacks: {
		starter: { label: '100 credits', price: 500, credits: 100 },
		studio: { label: '1,000 credits', price: 4000, credits: 1000 },
	},
})
