/**
 * @description Proves which errors count as a write that lost a race to a concurrent transaction.
 */

import { describe, expect, it } from 'vitest'

import { isTransientConflict } from './write-conflicts.js'

describe('isTransientConflict', () => {
	it('should recognize MongoDB transient transaction labels in each form the driver uses', () => {
		// Given: errors labelled as transient by array, by response, and by label set
		const byArray = { errorLabels: ['TransientTransactionError'] }
		const byResponse = { errorResponse: { errorLabels: ['TransientTransactionError'] } }
		const bySet = { errorLabelSet: new Set(['TransientTransactionError']) }
		// When / Then: each is a transient conflict
		expect([byArray, byResponse, bySet].map(isTransientConflict)).toStrictEqual([true, true, true])
	})

	it('should recognize a write conflict code wrapped as a cause', () => {
		// Given: an adapter error wrapping MongoDB's WriteConflict
		const wrapped = new Error('Write failed', { cause: { code: 112 } })
		// When / Then: it is a transient conflict
		expect(isTransientConflict(wrapped)).toBe(true)
	})

	it('should not treat other failures as conflicts', () => {
		// Given: a validation error, a duplicate key, and non-errors
		const failures = [new Error('Invalid'), { code: 11000 }, undefined, 'conflict']
		// When / Then: none is a transient conflict
		expect(failures.map(isTransientConflict)).toStrictEqual([false, false, false, false])
	})
})
