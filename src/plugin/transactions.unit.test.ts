/**
 * @description Telling a request inside a real database transaction from one that is not. Payload
 * leaves a settled promise on `transactionID` when the adapter has no transactions (Payload 3's
 * SQLite without `transactionOptions`), which must not count as one.
 */

import type { PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { transactionOf } from './entries.js'

describe('transactionOf', () => {
	it('should count only a transaction id, not its absence or a promise of none', () => {
		// Given: requests with no id, an id, a numeric id and the promise an adapter without transactions leaves
		// Payload swaps the promise for the id once one arrives, so any promise left means there is none.
		const requests: Partial<PayloadRequest>[] = [
			{},
			{ transactionID: 'tx-1' },
			{ transactionID: 7 },
			{ transactionID: Promise.resolve('') },
		]
		// When / Then: only the ids count
		expect(requests.map((req) => transactionOf(req))).toStrictEqual([false, true, true, false])
	})
})
