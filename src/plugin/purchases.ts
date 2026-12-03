/**
 * @description Issuing credits: one ledger row per purchase or grant, carrying one lot per credit
 * type, each expiring as its type declares. A key makes the issue happen once however often a
 * webhook or a product event repeats it; new lots repay outstanding debt first (the fold does it).
 */
import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload, PayloadRequest } from 'payload'

import { issueLots, roundCredits } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { appendOnce } from './entries.js'
import type { BillingBusy } from './entries.js'

/** @description Credits to issue to an account. */
export interface CreditIssue {
	readonly accountId: string
	/** @description Idempotency key, such as `payment:<reference>` or `daily:<user>:<day>`. */
	readonly key: string
	/** @description Credits per credit type. */
	readonly grants: Readonly<Record<string, number>>
	/** @description `purchase` for paid credits, `adjustment` for anything granted. */
	readonly kind: 'purchase' | 'adjustment'
	/** @description One of the catalog's reasons. */
	readonly reason: string
	readonly payment?: string | undefined
	readonly label?: string | undefined
	readonly note?: string | undefined
	readonly issuedBy?: string | undefined
}

/** @description Why credits were not issued. */
export type IssueError =
	| BillingBusy
	| { readonly code: 'KEY_CONFLICT' | 'INVALID_GRANT'; readonly message: string }

/**
 * @description Issues credits once per key.
 *
 * @returns `issued`, or `replayed` when the key already issued the same credits to the account.
 */
export async function issueCredits(
	payload: Payload,
	catalog: BillingCatalog,
	issue: CreditIssue,
	req?: PayloadRequest,
): Promise<Result<'issued' | 'replayed', IssueError>> {
	const unknownType = Object.keys(issue.grants).some(
		(type) => !Object.hasOwn(catalog.creditTypes, type),
	)
	const fractional = Object.values(issue.grants).some(
		(credits) => credits <= 0 || roundCredits(catalog, credits) !== credits,
	)
	if (unknownType || fractional || !Object.hasOwn(catalog.reasons, issue.reason)) {
		return err({
			code: 'INVALID_GRANT',
			message: 'Grant positive credits of declared types for a declared reason.',
		})
	}
	const credits = roundCredits(
		catalog,
		Object.values(issue.grants).reduce((sum, value) => sum + value, 0),
	)
	const appended = await appendOnce(payload, {
		accountId: issue.accountId,
		req,
		data: {
			key: issue.key,
			kind: issue.kind,
			credits,
			lots: issueLots(catalog, issue.grants, new Date()),
			reason: issue.reason,
			payment: issue.payment ?? null,
			label: issue.label ?? null,
			note: issue.note ?? null,
			issuedBy: issue.issuedBy ?? null,
		},
	})
	if (!appended.ok) {
		return appended
	}
	const previous = appended.value.row
	if (previous === undefined) {
		return ok('issued')
	}
	return previous.account === issue.accountId && previous.credits === credits
		? ok('replayed')
		: err({ code: 'KEY_CONFLICT', message: 'This key already issued different credits.' })
}
