/**
 * @description How billing reads and appends ledger rows. Every row an account's balance depends on
 * claims the account's next sequence through a unique `revision`, so concurrent writers serialize:
 * the loser re-reads and tries the next position. An account's state is its cached snapshot plus
 * the rows after it, folded by `payload-payments`; reads never sum the whole ledger.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload, PayloadRequest } from 'payload'

import { accountRef, slugsOf } from './ports.js'
import { asJson, ledgerRow } from './rows.js'
import type { LedgerRow, RowData } from './rows.js'
import { isTransientConflict } from './write-conflicts.js'
import { writesOf } from './writes.js'

export { stateOf } from './balance-state.js'
export { ledgerRow } from './rows.js'
export type { LedgerRow, RowData } from './rows.js'

/**
 * @description Whether a write with this request runs inside a transaction. Read it before the
 * write: a failed Payload write rolls the transaction back and removes its id from the request. An
 * adapter without transactions leaves the promise that resolved to no id, which is not one.
 */
export const transactionOf = (req: Partial<PayloadRequest> | undefined): boolean =>
	req?.transactionID !== undefined && !(req.transactionID instanceof Promise)

/** @description Attempts at a contended sequence before giving up with `BILLING_BUSY`. */
export const APPEND_ATTEMPTS = 16

/** @description The row with this key, if any. */
export async function ledgerEntry(
	payload: Payload,
	key: string,
	req?: Partial<PayloadRequest>,
): Promise<LedgerRow | undefined> {
	const result = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { key: { equals: key } },
		...(req ? { req } : {}),
	})
	return result.docs[0] === undefined ? undefined : ledgerRow.parse(result.docs[0])
}

/** @description The account's last sequence; zero for an account with no rows. */
async function lastSequence(
	payload: Payload,
	accountId: string,
	req?: Partial<PayloadRequest>,
): Promise<number> {
	const found = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		sort: '-sequence',
		where: { account: { equals: accountId } },
		...(req ? { req } : {}),
	})
	return found.docs[0] === undefined ? 0 : ledgerRow.parse(found.docs[0]).sequence
}

/**
 * @description Inserts a row at a sequence. `conflict` means another writer took the sequence or the
 * key first; the caller re-reads. Inside a transaction any failure, a conflict included, aborts the
 * transaction, so it propagates for the transaction's owner to retry.
 */
export async function insertAt(
	payload: Payload,
	input: {
		readonly accountId: string
		readonly sequence: number
		readonly data: RowData
		readonly req?: Partial<PayloadRequest> | undefined
	},
): Promise<'created' | 'conflict'> {
	const revision = `${input.accountId}#${String(input.sequence)}`
	const req = input.req
	// A failed Payload write rolls back the request's transaction and forgets its id, so whether
	// this write ran inside one is read before it.
	const enclosed = transactionOf(req)
	// Payload merges a write's context into the request it is given. The runtime flag must not stay
	// on a host's request, or the host's later ledger writes on it would skip the staff checks.
	const hostContext = req?.context
	try {
		const { lots, draws, ...fields } = input.data
		await writesOf(payload).create({
			collection: slugsOf(payload).ledger,
			data: {
				...fields,
				...(lots === undefined ? {} : { lots: asJson(lots) }),
				...(draws === undefined ? {} : { draws: asJson(draws) }),
				account: accountRef(payload, input.accountId),
				sequence: input.sequence,
				revision,
			},
			overrideAccess: true,
			context: { billingRuntime: true },
			...(req ? { req } : {}),
		})
		return 'created'
	} catch (error) {
		if (enclosed) {
			throw error
		}
		// A concurrent writer's uncommitted row: MongoDB reports a write conflict, not a duplicate.
		if (isTransientConflict(error)) {
			return 'conflict'
		}
		const competing = await payload.count({
			collection: slugsOf(payload).ledger,
			overrideAccess: true,
			where: { or: [{ revision: { equals: revision } }, { key: { equals: input.data.key } }] },
		})
		if (competing.totalDocs === 0) {
			throw error
		}
		return 'conflict'
	} finally {
		if (req !== undefined && hostContext !== undefined) {
			req.context = hostContext
		}
	}
}

/** @description The account could not claim a sequence within `APPEND_ATTEMPTS`. */
export interface BillingBusy {
	readonly code: 'BILLING_BUSY'
	readonly message: string
}

export const busy: BillingBusy = {
	code: 'BILLING_BUSY',
	message: 'Billing is busy. Retry the request.',
}

/**
 * @description Appends a row that does not depend on the account's balance, once per key. A row
 * already holding the key is returned as a replay for the caller to compare.
 */
export async function appendOnce(
	payload: Payload,
	input: {
		readonly accountId: string
		readonly data: RowData
		readonly req?: Partial<PayloadRequest> | undefined
	},
): Promise<Result<{ readonly replayed: boolean; readonly row?: LedgerRow }, BillingBusy>> {
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const existing = await ledgerEntry(payload, input.data.key, input.req)
		if (existing) {
			return ok({ replayed: true, row: existing })
		}
		const sequence = (await lastSequence(payload, input.accountId, input.req)) + 1
		const outcome = await insertAt(payload, { ...input, sequence })
		if (outcome === 'created') {
			return ok({ replayed: false })
		}
	}
	return err(busy)
}

/**
 * @description Runs two reads at once, or one after the other inside a request's transaction:
 * MongoDB refuses concurrent operations that start a session's transaction.
 */
export async function inOrder<A, B>(
	req: Partial<PayloadRequest> | undefined,
	reads: readonly [() => Promise<A>, () => Promise<B>],
): Promise<[A, B]> {
	const [first, second] = reads
	if (req === undefined) {
		return Promise.all([first(), second()])
	}
	const a = await first()
	return [a, await second()]
}
