/**
 * @description Buying time-limited access with credits. An offer from the catalog (a plan for a
 * number of days at a credit price) is paid like any product-priced debit, and its access grant is
 * written in the same transaction under a key derived from the debit, so on a transactional
 * database (Postgres, a MongoDB replica set) a purchase leaves both or neither. On a database
 * without transactions (such as SQLite) a failed grant leaves the debit, and replaying the key
 * writes the missing grant. Buying an offer again while its access is active extends it from the
 * current expiry.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import { commitTransaction, initTransaction, killTransaction } from 'payload'
import type { Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

import { allocateCredits, planAccounts } from '../index.js'
import type { BillingCatalog, InsufficientCredits } from '../index.js'
import type { Account } from './accounts.js'
import { balanceOf } from './balance.js'
import { APPEND_ATTEMPTS, busy, insertAt, ledgerEntry } from './entries.js'
import type { BillingBusy, LedgerRow } from './entries.js'
import { accountRef, slugsOf } from './ports.js'
import { isTransientConflict } from './write-conflicts.js'
import { writesOf } from './writes.js'

const DAY_MS = 86_400_000

/** @description A completed offer purchase. */
export interface OfferPurchase {
	readonly grant: { readonly plan: string; readonly expiresAt: Date }
	readonly credits: number
	readonly replayed: boolean
}

/** @description Why an offer was not bought. */
export type OfferError =
	| InsufficientCredits
	| BillingBusy
	| {
			readonly code: 'UNKNOWN_OFFER' | 'OFFER_UNAVAILABLE' | 'KEY_CONFLICT'
			readonly message: string
	  }

const grantDocument = z.object({ plan: z.string(), expiresAt: z.coerce.date() })

async function grantFor(payload: Payload, spendKey: string) {
	const found = await payload.find({
		collection: slugsOf(payload).accessGrants,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { key: { equals: `offer:${spendKey}` } },
	})
	return found.docs[0] === undefined ? undefined : grantDocument.parse(found.docs[0])
}

/** @description When new access to a plan starts: now, or when the account's current access ends. */
async function accessStart(payload: Payload, account: Account, plan: string, now: Date) {
	const active = await payload.find({
		collection: slugsOf(payload).accessGrants,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		sort: '-expiresAt',
		where: {
			and: [
				{ account: { equals: account.id } },
				{ plan: { equals: plan } },
				{ expiresAt: { greater_than: now.toISOString() } },
				{ revokedAt: { exists: false } },
			],
		},
	})
	const latest = active.docs[0] === undefined ? undefined : grantDocument.parse(active.docs[0])
	return latest === undefined ? now : latest.expiresAt
}

/** @description Writes the access an offer purchase bought, keyed by its spend. */
async function writeGrant(
	payload: Payload,
	input: {
		readonly key: string
		readonly account: Account
		readonly plan: string
		readonly reason: string
		readonly expiresAt: Date
	},
	req?: Partial<PayloadRequest>,
) {
	await writesOf(payload).create({
		collection: slugsOf(payload).accessGrants,
		data: {
			key: `offer:${input.key}`,
			account: accountRef(payload, input.account.id),
			plan: input.plan,
			reason: input.reason,
			expiresAt: input.expiresAt.toISOString(),
		},
		overrideAccess: true,
		...(req ? { req } : {}),
	})
	return { plan: input.plan, expiresAt: input.expiresAt }
}

/** @description Whether a failed write lost a race for the sequence or the key. */
async function lostRace(payload: Payload, account: Account, sequence: number, key: string) {
	const competing = await payload.count({
		collection: slugsOf(payload).ledger,
		overrideAccess: true,
		where: {
			or: [{ revision: { equals: `${account.id}#${String(sequence)}` } }, { key: { equals: key } }],
		},
	})
	return competing.totalDocs > 0
}

type Offer = BillingCatalog['offers'][string]

interface Purchase {
	readonly account: Account
	readonly offer: string
	readonly key: string
}

/** @description The first purchase under a key, writing its grant if a failed attempt lost it. */
async function replayPurchase(
	payload: Payload,
	offer: Offer,
	input: Purchase,
	previous: LedgerRow,
): Promise<Result<OfferPurchase, OfferError>> {
	if (previous.account !== input.account.id || previous.offer !== input.offer) {
		return err({ code: 'KEY_CONFLICT', message: 'This key bought something else.' })
	}
	const existing = await grantFor(payload, previous.key)
	if (existing !== undefined) {
		return ok({ grant: existing, credits: previous.credits, replayed: true })
	}
	const start = await accessStart(payload, input.account, offer.plan, previous.createdAt)
	const grant = await writeGrant(payload, {
		key: previous.key,
		account: input.account,
		plan: offer.plan,
		reason: offer.label,
		expiresAt: new Date(start.getTime() + offer.durationDays * DAY_MS),
	})
	return ok({ grant, credits: previous.credits, replayed: true })
}

/**
 * @description One attempt at a new purchase in a transaction; `undefined` means another writer
 * took the account's sequence or the key first, and the caller re-reads.
 */
async function attemptPurchase(
	payload: Payload,
	catalog: BillingCatalog,
	offer: Offer,
	input: Purchase & { readonly ledgerKey: string },
): Promise<Result<OfferPurchase, OfferError> | undefined> {
	const now = new Date()
	const balance = await balanceOf(payload, catalog, input.account.id, now)
	const paid = allocateCredits(
		catalog,
		{
			creditGrant: balance.plan.confirmedCredits,
			plan: balance.plan.plan,
			used: balance.used,
			lots: balance.lots,
		},
		offer.credits,
	)
	if (!paid.ok) {
		return paid
	}
	const start = await accessStart(payload, input.account, offer.plan, now)
	const expiresAt = new Date(start.getTime() + offer.durationDays * DAY_MS)
	const sequence = balance.revision + 1
	const key = input.ledgerKey
	// One request object carries the transaction id through every write.
	const req: Partial<PayloadRequest> & { payload: Payload } = { payload, context: {} }
	await initTransaction(req)
	try {
		const inserted = await insertAt(payload, {
			accountId: input.account.id,
			sequence,
			req,
			data: {
				key,
				kind: 'spend',
				offer: input.offer,
				label: offer.label,
				credits: offer.credits,
				period: balance.period.key,
				periodCredits: paid.value.periodCredits,
				purchasedCredits: paid.value.purchasedCredits,
				draws: paid.value.draws,
			},
		})
		// Without a transaction a lost position comes back as a conflict; the grant must not follow.
		if (inserted === 'conflict') {
			return undefined
		}
		await writeGrant(
			payload,
			{ key, account: input.account, plan: offer.plan, reason: offer.label, expiresAt },
			req,
		)
		await commitTransaction(req)
	} catch (error) {
		await killTransaction(req)
		if (isTransientConflict(error) || (await lostRace(payload, input.account, sequence, key))) {
			return undefined
		}
		throw error
	}
	return ok({ grant: { plan: offer.plan, expiresAt }, credits: offer.credits, replayed: false })
}

/**
 * @description Buys an offer for an account once per key. The caller has authorized the account.
 * A repeated key returns the first purchase; a key used for another account or offer conflicts.
 */
export async function purchaseOffer(
	payload: Payload,
	catalog: BillingCatalog,
	input: { readonly account: Account; readonly offer: string; readonly key: string },
): Promise<Result<OfferPurchase, OfferError>> {
	const offer = catalog.offers[input.offer]
	if (offer === undefined) {
		return err({ code: 'UNKNOWN_OFFER', message: 'That offer does not exist.' })
	}
	if (!planAccounts(catalog, offer.plan).includes(input.account.type)) {
		return err({
			code: 'OFFER_UNAVAILABLE',
			message: 'That offer is not available to this account.',
		})
	}
	const ledgerKey = `offer:${input.key}`
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		const previous = await ledgerEntry(payload, ledgerKey)
		const outcome =
			previous === undefined
				? await attemptPurchase(payload, catalog, offer, { ...input, ledgerKey })
				: await replayPurchase(payload, offer, input, previous)
		if (outcome !== undefined) {
			return outcome
		}
	}
	return err(busy)
}
