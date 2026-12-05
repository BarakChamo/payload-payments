/**
 * @description The shapes of billing rows as Payload stores them: the parsed ledger row, the data a
 * new row is written from, the relationship id every billing collection stores, and the JSON form
 * of values kept in JSON fields. Leaf module: storage operations build on it.
 */

import { z } from 'zod'

import type { Draw, FailurePolicy, IssuedLot } from '../index.js'
import { ENTRY_KINDS } from './slugs.js'

const rawId = z.union([z.string(), z.number()])

/** @description A relationship as Payload returns it (an id, or the populated document), as text. */
export const relationId = z
	.union([rawId, z.object({ id: rawId })])
	.transform((value) => String(typeof value === 'object' ? value.id : value))

const numeric = z
	.number()
	.nullish()
	.transform((value) => value ?? 0)
const text = z
	.string()
	.nullish()
	.transform((value) => value ?? undefined)
const optionalDate = z.coerce
	.date()
	.nullish()
	.transform((value) => value ?? undefined)
const lotSchema = z.object({ type: z.string(), credits: z.number(), expiresAt: optionalDate })
const drawSchema = z.object({ lot: z.string(), credits: z.number() })
const lotsSchema = z
	.array(lotSchema)
	.nullish()
	.transform((value) => value ?? undefined)
const drawsSchema = z
	.array(drawSchema)
	.nullish()
	.transform((value) => value ?? undefined)
/**
 * @description A reservation's failure policy as its row stores it: `release`, `capture`, or
 * `capture:<units>`.
 */
const policySchema = z
	.string()
	.nullish()
	.transform((value): FailurePolicy | undefined => {
		if (value === 'release' || value === 'capture') {
			return value
		}
		const units = value?.startsWith('capture:') === true ? Number(value.slice(8)) : Number.NaN
		return Number.isFinite(units) ? { capture: units } : undefined
	})

/** @description A failure policy in the form a row stores. */
export function policyText(policy: FailurePolicy): string {
	return typeof policy === 'string' ? policy : `capture:${String(policy.capture)}`
}

const disputeSchema = z
	.enum(['opened', 'won', 'lost'])
	.nullish()
	.transform((value) => value ?? undefined)

const reviewSchema = z
	.enum(['held', 'released'])
	.nullish()
	.transform((value) => value ?? undefined)

/** @description A ledger row as Payload returns it, parsed. */
export const ledgerRow = z.object({
	account: relationId,
	key: z.string(),
	sequence: z.number(),
	operation: text,
	createdAt: z.coerce.date(),
	revision: text,
	kind: z.enum(ENTRY_KINDS),
	meter: text,
	quantity: numeric,
	credits: numeric,
	included: numeric,
	periodCredits: numeric,
	purchasedCredits: numeric,
	overage: numeric,
	period: text,
	lots: lotsSchema,
	draws: drawsSchema,
	payment: text,
	debt: numeric,
	dispute: disputeSchema,
	review: reviewSchema,
	reason: text,
	label: text,
	offer: text,
	note: text,
	reservedUntil: optionalDate,
	onFailure: policySchema,
})
export type LedgerRow = z.infer<typeof ledgerRow>

/** @description Data for a new row, without the account and the fields sequencing fills in. */
export interface RowData {
	readonly key: string
	readonly kind: (typeof ENTRY_KINDS)[number]
	readonly operation?: string | null
	readonly meter?: string | null
	readonly quantity?: number
	readonly period?: string | null
	readonly included?: number
	readonly periodCredits?: number
	readonly purchasedCredits?: number
	readonly overage?: number
	readonly credits?: number
	readonly reason?: string | null
	readonly lots?: readonly IssuedLot[]
	readonly draws?: readonly Draw[]
	readonly payment?: string | null
	readonly debt?: number
	readonly dispute?: 'opened' | 'won' | 'lost'
	readonly review?: 'held' | 'released'
	readonly offer?: string | null
	readonly label?: string | null
	readonly issuedBy?: string | null
	readonly note?: string | null
	readonly reservedUntil?: Date | null
	/** @description Written with `policyText`. */
	readonly onFailure?: string | null
}

const jsonValue = z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())])

/**
 * @description A value as a JSON field stores it: serialized and read back, so dates become ISO
 * strings exactly as the database would return them.
 */
export function asJson(value: unknown): Record<string, unknown> | unknown[] {
	const serialized = JSON.stringify(value)
	const parsed: unknown = JSON.parse(serialized)
	return jsonValue.parse(parsed)
}
