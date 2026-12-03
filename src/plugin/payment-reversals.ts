/**
 * @description Reversing a payment's credits for a refund or a chargeback, once per provider event:
 * its lots lose the refunded share, spent credits are written off or become debt as the catalog's
 * policy says, and access bought with the reversed lots is revoked when the catalog asks for it.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import { refundFraction, reversalOf } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { APPEND_ATTEMPTS, busy, insertAt, ledgerEntry, ledgerRow, stateOf } from './entries.js'
import { paymentByReference, setPayment, unknownPayment } from './payment-records.js'
import type { PaymentError } from './payment-records.js'
import { slugsOf } from './ports.js'

/** @description Money returned so far, summed from the payment's reversal rows. */
async function refundedTotal(payload: Payload, reference: string): Promise<number> {
	// Bounded by the payment's refunds and chargebacks.
	const rows = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		where: { and: [{ payment: { equals: reference } }, { kind: { equals: 'reversal' } }] },
	})
	return rows.docs.reduce((sum, document) => sum + ledgerRow.parse(document).quantity, 0)
}

/** @description Revokes access bought with credits from a reversed payment's lots. */
async function revokeFundedAccess(payload: Payload, accountId: string, lots: ReadonlySet<string>) {
	// Bounded by the account's offer purchases.
	const spends = await payload.find({
		collection: slugsOf(payload).ledger,
		depth: 0,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		where: {
			and: [
				{ account: { equals: accountId } },
				{ kind: { equals: 'spend' } },
				{ offer: { exists: true } },
			],
		},
	})
	const funded = spends.docs
		.map((document) => ledgerRow.parse(document))
		.filter((row) => (row.draws ?? []).some((draw) => lots.has(draw.lot)))
	for (const row of funded) {
		const grants = await payload.find({
			collection: slugsOf(payload).accessGrants,
			depth: 0,
			limit: 1,
			overrideAccess: true,
			where: { and: [{ key: { equals: `offer:${row.key}` } }, { revokedAt: { exists: false } }] },
		})
		const grant = grants.docs[0]
		if (grant !== undefined) {
			await payload.update({
				collection: slugsOf(payload).accessGrants,
				id: grant.id,
				data: { revokedAt: new Date().toISOString() },
				overrideAccess: true,
			})
		}
	}
}

/**
 * @description Reverses `amount` (minor units) of a confirmed payment once per provider event: its
 * lots lose that share of their credits, and credits already spent are written off or become debt
 * as the catalog's reversal policy says. Access bought with the reversed lots is revoked when the
 * catalog asks for it.
 */
export async function reverse(
	payload: Payload,
	catalog: BillingCatalog,
	input: {
		readonly reference: string
		readonly amount: number
		readonly cause: 'refund' | 'chargeback'
		readonly eventId: string
	},
): Promise<Result<'reversed' | 'replayed', PaymentError>> {
	const payment = await paymentByReference(payload, input.reference)
	if (payment === undefined) {
		return err(unknownPayment)
	}
	if (payment.status !== 'confirmed') {
		return err({ code: 'NOT_REFUNDABLE', message: 'Only a confirmed payment can be reversed.' })
	}
	const key = `reverse:${payment.reference}:${input.eventId}`
	for (let attempt = 0; attempt < APPEND_ATTEMPTS; attempt += 1) {
		if (await ledgerEntry(payload, key)) {
			return ok('replayed')
		}
		const left = payment.amount - (await refundedTotal(payload, payment.reference))
		const amount = Math.min(input.amount, left)
		if (amount <= 0) {
			return err({ code: 'NOT_REFUNDABLE', message: 'This payment has been fully reversed.' })
		}
		const now = new Date()
		const state = await stateOf(payload, catalog, payment.account)
		const reversal = reversalOf(catalog, state, {
			payment: payment.reference,
			fraction: refundFraction(amount, payment.amount),
			cause: input.cause,
			now,
		})
		const written = await insertAt(payload, {
			accountId: payment.account,
			sequence: state.sequence + 1,
			data: {
				key,
				kind: 'reversal',
				payment: payment.reference,
				reason: input.cause,
				// A reversal's quantity is the money it returned, in the payment's minor units.
				quantity: amount,
				credits: -reversal.draws.reduce((sum, draw) => sum + draw.credits, 0),
				draws: reversal.draws,
				debt: reversal.debt,
				note: `${input.cause} ${input.eventId}; ${String(reversal.absorbed)} spent credits written off`,
			},
		})
		if (written === 'created') {
			await setPayment(payload, payment, {
				refunded: await refundedTotal(payload, payment.reference),
			})
			if (catalog.reversals.revokeAccess) {
				const lots = state.lots.filter((lot) => lot.payment === payment.reference)
				await revokeFundedAccess(payload, payment.account, new Set(lots.map((lot) => lot.id)))
			}
			return ok('reversed')
		}
	}
	return err(busy)
}
