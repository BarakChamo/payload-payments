/**
 * @description An account's balance state as storage reads it: the cached snapshot in
 * `billing-balances` plus every ledger row after it, folded by `payload-payments`. The snapshot
 * is a cache refreshed as the tail grows; a missing, stale or foreign-catalog snapshot is rebuilt
 * from the ledger.
 */

import type { Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

import { EMPTY_BALANCE, balanceStateSchema, foldFingerprint, project } from '../index.js'
import type { BalanceState, BillingCatalog } from '../index.js'
import { accountRef, slugsOf } from './ports.js'
import { asJson, ledgerRow } from './rows.js'
import { writesOf } from './writes.js'

/** @description Rows a snapshot may lag before a read refreshes it. */
const SNAPSHOT_AFTER = 25

const snapshotDocument = z.object({
	id: z.union([z.string(), z.number()]),
	fingerprint: z.string(),
	state: z.unknown(),
})

async function readSnapshot(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	req?: Partial<PayloadRequest>,
) {
	const found = await payload.find({
		collection: slugsOf(payload).balances,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { account: { equals: accountId } },
		...(req ? { req } : {}),
	})
	const document = snapshotDocument.safeParse(found.docs[0])
	if (!document.success || document.data.fingerprint !== foldFingerprint(catalog)) {
		return { id: document.success ? document.data.id : undefined, state: EMPTY_BALANCE }
	}
	const state = balanceStateSchema.safeParse(document.data.state)
	return { id: document.data.id, state: state.success ? state.data : EMPTY_BALANCE }
}

/**
 * @description Stores the fold as the account's snapshot. Best effort: it is a cache, so a lost race
 * or a failed write only means the next read folds a longer tail.
 */
async function saveSnapshot(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	previous: string | number | undefined,
	state: BalanceState,
): Promise<void> {
	const data = {
		sequence: state.sequence,
		fingerprint: foldFingerprint(catalog),
		state: asJson(state),
	}
	try {
		await (previous === undefined
			? writesOf(payload).create({
					collection: slugsOf(payload).balances,
					data: { account: accountRef(payload, accountId), ...data },
					overrideAccess: true,
				})
			: payload.update({
					collection: slugsOf(payload).balances,
					id: previous,
					data,
					overrideAccess: true,
				}))
	} catch (error) {
		payload.logger.warn({ err: error, msg: 'Billing snapshot not saved; it will be rebuilt.' })
	}
}

/**
 * @description The account's balance state: its snapshot plus every row after it, in sequence
 * order. Refreshes the snapshot when the tail has grown; never inside a caller's transaction.
 */
export async function stateOf(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	req?: Partial<PayloadRequest>,
): Promise<BalanceState> {
	const snapshot = await readSnapshot(payload, catalog, accountId, req)
	// Bounded by SNAPSHOT_AFTER plus the rows written since the last refresh.
	const tail = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 0,
		overrideAccess: true,
		pagination: false,
		sort: 'sequence',
		where: {
			and: [
				{ account: { equals: accountId } },
				{ sequence: { greater_than: snapshot.state.sequence } },
			],
		},
		...(req ? { req } : {}),
	})
	const entries = tail.docs.map((document) => ledgerRow.parse(document))
	const state = project(catalog, entries, snapshot.state)
	if (entries.length >= SNAPSHOT_AFTER && req?.transactionID === undefined) {
		await saveSnapshot(payload, catalog, accountId, snapshot.id, state)
	}
	return state
}
