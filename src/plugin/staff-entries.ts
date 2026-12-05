/**
 * @description Adjustments staff add in the admin UI. A positive adjustment issues a lot of the
 * chosen credit type (expiring as the type declares unless staff set a date); a negative one
 * removes credits from the account's lots in spend order and is refused when the account holds
 * fewer. Both take the account's next sequence, so they fold in order with the runtime's rows.
 * The stored row holds only what staff may set and what this module derives: any other field in
 * the request (lots, draws, a payment, a sequence) is dropped, so staff cannot write what the fold
 * trusts.
 */

import { APIError } from 'payload'
import type { PayloadRequest } from 'payload'
import { z } from 'zod'

import { drawFrom, issueLots, roundCredits, spendableLots } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { stateOf } from './entries.js'
import { accountRef } from './ports.js'
import { relationId } from './rows.js'

/** @description The fields staff may set on an adjustment; the parse drops every other one. */
const staffInput = z.object({
	account: relationId,
	key: z.string().optional(),
	kind: z.literal('adjustment').default('adjustment'),
	credits: z.number().refine((credits) => credits !== 0),
	creditType: z.string().nullish(),
	expiresAt: z.coerce.date().nullish(),
	reason: z.string().nullish(),
	note: z.string().nullish(),
})

/** @description Completes a staff adjustment before it is stored; throws a 400 the admin UI shows. */
export async function prepareStaffEntry(
	req: PayloadRequest,
	catalog: BillingCatalog,
	data: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const input = staffInput.safeParse(data)
	if (!input.success) {
		throw new APIError('Staff may add adjustments of a non-zero number of credits.', 400)
	}
	const { account, credits } = input.data
	if (roundCredits(catalog, credits) !== credits) {
		throw new APIError('This catalog uses whole credits.', 400)
	}
	const type = input.data.creditType ?? catalog.defaultCreditType
	if (!Object.hasOwn(catalog.creditTypes, type)) {
		throw new APIError('Choose a credit type this catalog issues.', 400)
	}
	const now = new Date()
	const state = await stateOf(req.payload, catalog, account, req)
	const sequence = state.sequence + 1
	const { key } = input.data
	const creditType = input.data.creditType ?? undefined
	const expiresAt = input.data.expiresAt ?? undefined
	const note = input.data.note ?? undefined
	const base = {
		account: accountRef(req.payload, account),
		credits,
		...(key === undefined ? {} : { key }),
		...(creditType === undefined ? {} : { creditType }),
		...(expiresAt === undefined ? {} : { expiresAt }),
		...(note === undefined ? {} : { note }),
		kind: 'adjustment',
		reason: input.data.reason ?? 'adjustment',
		sequence,
		revision: `${account}#${String(sequence)}`,
		issuedBy: req.user ? String(req.user.id) : null,
	}
	if (credits > 0) {
		const [lot] = issueLots(catalog, { [type]: credits }, now)
		const lotExpiry = expiresAt ?? lot?.expiresAt
		return { ...base, lots: [{ type, credits, ...(lotExpiry ? { expiresAt: lotExpiry } : {}) }] }
	}
	const removal = drawFrom(catalog, spendableLots(catalog, state, now), -credits)
	if (removal.short > 0) {
		throw new APIError(
			`The account holds ${String(roundCredits(catalog, -credits - removal.short))} spendable credits.`,
			400,
		)
	}
	return { ...base, draws: removal.draws }
}
