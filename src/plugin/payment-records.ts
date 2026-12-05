/**
 * @description The record of money for credit packs: the `billing-payments` collection, the parsed
 * payment record adapters and billing read, and the lookups and writes on it. A record is created
 * pending with its quote snapshotted; the payment operations move it on.
 */

import type { CollectionConfig, Payload } from 'payload'
import { z } from 'zod'

import type { Quote } from '../index.js'
import type { Account } from './accounts.js'
import { withoutAuthorship } from './authorship.js'
import type { BillingBusy } from './entries.js'
import { accessFrom, accountRef, slugsOf } from './ports.js'
import type { CollectionPorts } from './ports.js'
import type { IssueError } from './purchases.js'
import { relationId } from './rows.js'
import { writesOf } from './writes.js'

/** @description The payments collection: written only by the runtime, read by staff. */
export function paymentsCollection(ports: CollectionPorts): CollectionConfig {
	return {
		slug: ports.slugs.payments,
		access: {
			create: () => false,
			delete: () => false,
			read: accessFrom(ports.access.read),
			update: () => false,
		},
		admin: {
			group: ports.group,
			useAsTitle: 'reference',
			defaultColumns: [
				'reference',
				'account',
				'provider',
				'status',
				'amount',
				'currency',
				'createdAt',
			],
		},
		fields: [
			{ name: 'reference', type: 'text', required: true, unique: true },
			{
				name: 'account',
				type: 'relationship',
				relationTo: ports.accountsSlug,
				required: true,
				index: true,
			},
			{ name: 'provider', type: 'text', required: true },
			// The provider's id for the checkout, saved when it starts; its lookups use it.
			{ name: 'checkoutRef', type: 'text', index: true },
			// The provider's id for the money itself, saved on confirmation; refunds use it.
			{ name: 'providerRef', type: 'text', index: true },
			{
				name: 'status',
				type: 'select',
				options: ['pending', 'confirmed', 'failed'],
				defaultValue: 'pending',
				required: true,
			},
			{ name: 'refunded', type: 'number', defaultValue: 0 },
			{
				name: 'dispute',
				type: 'select',
				options: ['none', 'open', 'won', 'lost'],
				defaultValue: 'none',
				required: true,
			},
			// Staff review of the payment, such as after a fraud warning; `held` freezes its credits.
			{
				name: 'review',
				type: 'select',
				options: ['none', 'flagged', 'held', 'released'],
				defaultValue: 'none',
				required: true,
			},
			{ name: 'pack', type: 'text', required: true },
			{ name: 'label', type: 'text', required: true },
			{ name: 'currency', type: 'text', required: true },
			// Minor units of `currency`, and the same purchase in the primary currency for reporting.
			{ name: 'amount', type: 'number', required: true },
			{ name: 'amountInPrimary', type: 'number', required: true },
			{ name: 'rate', type: 'number' },
			{ name: 'priceSource', type: 'text', required: true },
			{ name: 'grants', type: 'json', required: true },
			{ name: 'credits', type: 'number', required: true },
			{ name: 'quoteExpiresAt', type: 'date', required: true },
			{ name: 'confirmedAt', type: 'date' },
			// When billing last asked the provider about a pending payment; reconcile goes oldest first.
			{ name: 'lastCheckedAt', type: 'date' },
		],
		indexes: [{ fields: ['status', 'lastCheckedAt'] }],
		versions: false,
		...withoutAuthorship,
	}
}

const optionalText = z
	.string()
	.nullish()
	.transform((value) => value ?? undefined)

/**
 * @description A payment's staff review state as stored; rows written before reviews existed have
 * none.
 */
export const paymentReviewSchema = z
	.enum(['none', 'flagged', 'held', 'released'])
	.nullish()
	.transform((value) => value ?? 'none')

const paymentDocument = z.object({
	id: z.union([z.string(), z.number()]),
	reference: z.string(),
	account: relationId,
	provider: z.string(),
	checkoutRef: optionalText,
	providerRef: optionalText,
	status: z.enum(['pending', 'confirmed', 'failed']),
	refunded: z
		.number()
		.nullish()
		.transform((value) => value ?? 0),
	dispute: z.enum(['none', 'open', 'won', 'lost']),
	review: paymentReviewSchema,
	pack: z.string(),
	label: z.string(),
	currency: z.string(),
	amount: z.number(),
	amountInPrimary: z.number(),
	rate: z.number().nullish(),
	priceSource: z.string(),
	grants: z.record(z.string(), z.number()),
	credits: z.number(),
	quoteExpiresAt: z.coerce.date(),
	lastCheckedAt: z.coerce
		.date()
		.nullish()
		.transform((value) => value ?? undefined),
})

/** @description A payment as adapters and billing read it. */
export type PaymentRecord = z.infer<typeof paymentDocument>

/** @description Why a payment operation did nothing. */
export type PaymentError =
	| BillingBusy
	| IssueError
	| {
			readonly code:
				| 'UNKNOWN_PAYMENT'
				| 'PAYMENT_MISMATCH'
				| 'PAYMENT_LATE'
				| 'NOT_REFUNDABLE'
				| 'NOT_UNDER_REVIEW'
			readonly message: string
	  }

export const unknownPayment = { code: 'UNKNOWN_PAYMENT' as const, message: 'No such payment.' }

/** @description The payment with this reference. */
export async function paymentByReference(
	payload: Payload,
	reference: string,
): Promise<PaymentRecord | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).payments,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { reference: { equals: reference } },
	})
	return found.docs[0] === undefined ? undefined : paymentDocument.parse(found.docs[0])
}

/** @description The payment whose checkout a provider knows by this id. */
export async function paymentByCheckoutRef(
	payload: Payload,
	provider: string,
	checkoutRef: string,
): Promise<PaymentRecord | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).payments,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { and: [{ provider: { equals: provider } }, { checkoutRef: { equals: checkoutRef } }] },
	})
	return found.docs[0] === undefined ? undefined : paymentDocument.parse(found.docs[0])
}

/** @description The payment a provider knows by its own id. */
export async function paymentByProviderRef(
	payload: Payload,
	provider: string,
	providerRef: string,
): Promise<PaymentRecord | undefined> {
	const found = await payload.find({
		collection: slugsOf(payload).payments,
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { and: [{ provider: { equals: provider } }, { providerRef: { equals: providerRef } }] },
	})
	return found.docs[0] === undefined ? undefined : paymentDocument.parse(found.docs[0])
}

/** @description Creates a pending payment from a quote, for one provider to collect. */
export async function createPayment(
	payload: Payload,
	input: {
		readonly account: Account
		readonly quote: Quote
		readonly provider: string
		/** @description The catalog's `quoteMinutes`: how long the quote can be paid. */
		readonly quoteMinutes: number
		/** @description A reference derived from the caller's key; a random one otherwise. */
		readonly reference?: string
	},
): Promise<PaymentRecord> {
	const { quote } = input
	const document = await writesOf(payload).create({
		collection: slugsOf(payload).payments,
		data: {
			// 32 hex characters: within every provider's reference rules (no `_`, at most 32).
			reference: input.reference ?? crypto.randomUUID().replaceAll('-', ''),
			account: accountRef(payload, input.account.id),
			provider: input.provider,
			status: 'pending',
			dispute: 'none',
			review: 'none',
			refunded: 0,
			pack: quote.pack,
			label: quote.label,
			currency: quote.currency,
			amount: quote.amount,
			amountInPrimary: quote.amountInPrimary,
			rate: quote.rate,
			priceSource: quote.priceSource,
			grants: { ...quote.grants },
			credits: quote.credits,
			quoteExpiresAt: new Date(Date.now() + input.quoteMinutes * 60_000).toISOString(),
		},
		overrideAccess: true,
	})
	return paymentDocument.parse(document)
}

/** @description The fields billing changes on a payment after creating it. */
export interface PaymentUpdate {
	readonly status?: PaymentRecord['status']
	readonly checkoutRef?: string
	readonly providerRef?: string
	readonly confirmedAt?: string
	readonly lastCheckedAt?: string
	readonly refunded?: number
	readonly dispute?: PaymentRecord['dispute']
	readonly review?: PaymentRecord['review']
}

/**
 * @description Pending payments a provider has a checkout for, created before `before`, that
 * billing has never asked about, then those asked about longest ago; at most `limit`.
 */
export async function pendingCheckouts(
	payload: Payload,
	input: { readonly providers: readonly string[]; readonly before: Date; readonly limit: number },
): Promise<readonly PaymentRecord[]> {
	const pending = [
		{ status: { equals: 'pending' } },
		{ provider: { in: [...input.providers] } },
		{ checkoutRef: { exists: true } },
		{ createdAt: { less_than: input.before.toISOString() } },
	]
	const query = async (checked: boolean, limit: number) =>
		payload.find({
			collection: slugsOf(payload).payments,
			depth: 0,
			limit,
			overrideAccess: true,
			sort: checked ? 'lastCheckedAt' : 'createdAt',
			where: { and: [...pending, { lastCheckedAt: { exists: checked } }] },
		})
	// Two queries, because databases disagree on where an unset `lastCheckedAt` sorts.
	const neverChecked = await query(false, input.limit)
	const rest = input.limit - neverChecked.docs.length
	const checked = rest > 0 ? await query(true, rest) : undefined
	return [...neverChecked.docs, ...(checked?.docs ?? [])].map((document) =>
		paymentDocument.parse(document),
	)
}

/** @description Updates a payment's mutable fields. */
export async function setPayment(payload: Payload, payment: PaymentRecord, data: PaymentUpdate) {
	await payload.update({
		collection: slugsOf(payload).payments,
		id: payment.id,
		data,
		overrideAccess: true,
	})
}
