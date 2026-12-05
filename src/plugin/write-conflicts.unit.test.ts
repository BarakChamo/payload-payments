/** @description Proves which errors count as a write that lost a race to a concurrent transaction. */

import { describe, expect, it, vi } from 'vitest'

import { isTransientConflict, retryTransient } from './write-conflicts.js'

describe('isTransientConflict', () => {
	it('should recognize MongoDB transient transaction labels in each form the driver uses', () => {
		// Given: errors labelled as transient by array, by response, and by label set
		const byArray = { errorLabels: ['TransientTransactionError'] }
		const byResponse = { errorResponse: { errorLabels: ['TransientTransactionError'] } }
		const bySet = { errorLabelSet: new Set(['TransientTransactionError']) }
		// When / Then: each is a transient conflict
		expect([byArray, byResponse, bySet].map((error) => isTransientConflict(error))).toStrictEqual([
			true,
			true,
			true,
		])
	})

	it('should recognize a write conflict code wrapped as a cause', () => {
		// Given: an adapter error wrapping MongoDB's WriteConflict
		const wrapped = new Error('Write failed', { cause: { code: 112 } })
		// When / Then: it is a transient conflict
		expect(isTransientConflict(wrapped)).toBe(true)
	})

	it('should not treat other failures as conflicts', () => {
		// Given: a validation error, a duplicate key, and non-errors
		const failures = [new Error('Invalid'), { code: 11_000 }, undefined, 'conflict']
		// When / Then: none is a transient conflict
		expect(failures.map((error) => isTransientConflict(error))).toStrictEqual([
			false,
			false,
			false,
			false,
		])
	})
})

describe('retryTransient', () => {
	const conflict = Object.assign(new Error('Write conflict'), {
		errorLabels: ['TransientTransactionError'],
	})

	it('should run the work again after a transient conflict and return its result', async () => {
		// Given: work that loses one race, then succeeds
		const work = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(conflict)
			.mockResolvedValueOnce('applied')
		// When: it runs with retries
		const result = await retryTransient(work, 3)
		// Then: the second attempt's result comes back
		expect([result, work.mock.calls.length]).toStrictEqual(['applied', 2])
	})

	it('should rethrow any other failure at once', async () => {
		// Given: work that fails for a reason a retry cannot fix
		const invalid = new Error('Invalid')
		const work = vi.fn<() => Promise<string>>().mockRejectedValue(invalid)
		// When / Then: the failure surfaces after one attempt
		await expect(retryTransient(work, 3)).rejects.toBe(invalid)
		expect(work).toHaveBeenCalledTimes(1)
	})

	it('should give up after the attempt bound and surface the last conflict', async () => {
		// Given: work that always loses the race
		const work = vi.fn<() => Promise<string>>().mockRejectedValue(conflict)
		// When / Then: the conflict surfaces after exactly the bound
		await expect(retryTransient(work, 3)).rejects.toBe(conflict)
		expect(work).toHaveBeenCalledTimes(3)
	})
})
