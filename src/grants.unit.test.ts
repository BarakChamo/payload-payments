/** @description Paid plan time determines the credit grant in an upgrade month. */
import { expect, test } from 'vitest'

import { windowGrant } from './grants.js'

test('grants half the credit difference on a halfway upgrade, regardless of delivery order', () => {
	const start = new Date('2026-11-01T00:00:00Z')
	const end = new Date('2026-12-01T00:00:00Z')
	const upgraded = { start: new Date('2026-11-16T00:00:00Z'), credits: 500 }
	expect(windowGrant(start, end, [upgraded, { start, credits: 100 }])).toBe(300)
	expect(
		windowGrant(end, new Date('2027-01-01T00:00:00Z'), [upgraded, { start, credits: 100 }]),
	).toBe(500)
})

test('rounds a prorated grant down when credits are whole', () => {
	// Given: a third of a month on a 100-credit plan and the rest on a 200-credit plan
	const start = new Date('2026-11-01T00:00:00Z')
	const end = new Date('2026-12-01T00:00:00Z')
	const upgraded = { start: new Date('2026-11-11T00:00:00Z'), credits: 200 }
	// When: the window's grant is computed with and without whole credits
	const changes = [{ start, credits: 100 }, upgraded]
	// Then: the fractional grant is floored to a whole credit
	expect(windowGrant(start, end, changes)).toBe(166.666667)
	expect(windowGrant(start, end, changes, { integerCredits: true })).toBe(166)
})
