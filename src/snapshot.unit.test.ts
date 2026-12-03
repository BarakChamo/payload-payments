/** @description Delayed reads for an earlier payer cannot re-enable gated actions. */
import { expect, test } from 'vitest'

import { snapshotReader } from './snapshot.js'

test('clears the visible decision during a switch and ignores the previous payer response', async () => {
	const oldAccount = Promise.withResolvers<string>()
	const selectedAccount = Promise.withResolvers<string>()
	const reads = [oldAccount.promise, selectedAccount.promise].values()
	const values: (string | undefined)[] = []
	const refresh = snapshotReader(
		async () => reads.next().value,
		(value) => {
			values.push(value)
		},
	)
	const first = refresh()
	const second = refresh()
	selectedAccount.resolve('team')
	await second
	oldAccount.resolve('personal')
	await first
	expect(values).toStrictEqual([undefined, undefined, 'team'])
})
