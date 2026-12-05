// @vitest-environment jsdom
/**
 * @description The billing provider mounted in a browser: one seeded by the server keeps that
 * snapshot and does not load again on mount; one without loads, and reloads when the window
 * regains focus either way.
 */

import { ok } from '@tenets/result'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import type { AccountsResponse } from './http.js'
import { createBillingHooks } from './react.js'

const snapshot: AccountsResponse = {
	payerId: null,
	accountTypes: [],
	accounts: [],
	catalog: { creditPacks: [], currency: 'usd', meters: [], plans: [] },
	subscriptions: null,
}

/** @description A provider whose loads are counted. */
function counted() {
	const loads = { count: 0 }
	const hooks = createBillingHooks(async () => {
		loads.count += 1
		return ok(snapshot)
	}, [])
	return { loads, BillingProvider: hooks.BillingProvider }
}

const mounted: Root[] = []

beforeAll(() => {
	Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true)
})

afterEach(() => {
	act(() => {
		for (const root of mounted.splice(0)) {
			root.unmount()
		}
	})
})

/** @description Mounts `element` in a fresh container and lets its effects and loads settle. */
async function mount(element: ReturnType<typeof createElement>) {
	const root = createRoot(document.createElement('div'))
	mounted.push(root)
	await act(async () => {
		root.render(element)
	})
}

describe('BillingProvider in the browser', () => {
	it('should not load again on mount when the server seeded it', async () => {
		// Given: providers with and without a snapshot from the server
		const seeded = counted()
		const unseeded = counted()
		// When: each mounts
		await mount(createElement(seeded.BillingProvider, { initial: ok(snapshot) }))
		const seededLoads = seeded.loads.count
		await mount(createElement(unseeded.BillingProvider))
		// Then: only the unseeded one loaded
		expect([seededLoads, unseeded.loads.count]).toStrictEqual([0, 1])
	})

	it('should reload a seeded snapshot when the window regains focus', async () => {
		// Given: a provider the server seeded
		const seeded = counted()
		await mount(createElement(seeded.BillingProvider, { initial: ok(snapshot) }))
		// When: the window regains focus
		await act(async () => {
			globalThis.dispatchEvent(new Event('focus'))
		})
		// Then: it loaded once
		expect(seeded.loads.count).toBe(1)
	})
})
