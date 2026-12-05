/**
 * @description The billing provider's first paint: a server-rendered page that already read the
 * snapshot seeds the provider with it, so billing shows before hydration; without one it loads.
 */

import { ok } from '@tenets/result'
import { createElement } from 'react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import type { AccountsResponse } from './http.js'
import { createBillingHooks } from './react.js'

const snapshot: AccountsResponse = {
	payerId: null,
	accountTypes: [],
	accounts: [],
	catalog: { creditPacks: [], currency: 'usd', meters: [], plans: [] },
	subscriptions: null,
}

const { BillingProvider, useBillingAccount } = createBillingHooks(async () => ok(snapshot), [])

function Status() {
	const { billing } = useBillingAccount()
	return createElement(
		'p',
		null,
		billing === undefined ? 'loading' : `currency ${billing.catalog.currency}`,
	)
}

describe('BillingProvider', () => {
	it('should paint the snapshot it was given on the first render', () => {
		// Given: a snapshot the server already read
		const initial = ok(snapshot)
		// When: the page renders on the server with it, and without one
		const seeded = renderToString(
			createElement(BillingProvider, { initial }, createElement(Status)),
		)
		const unseeded = renderToString(createElement(BillingProvider, null, createElement(Status)))
		// Then: the seeded page shows billing at once; the other waits for its load
		expect([seeded, unseeded]).toStrictEqual(['<p>currency usd</p>', '<p>loading</p>'])
	})
})
