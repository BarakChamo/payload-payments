/**
 * @description The stored form of a fold: the schema that parses a cached `BalanceState` back from
 * JSON, and the fingerprint of the catalog rules it was folded under. A snapshot that fails to
 * parse or carries another fingerprint is discarded and rebuilt from the ledger.
 */

import { z } from 'zod'

import type { BillingCatalog } from './catalog.js'
import type { BalanceState } from './ledger-types.js'

const counts = z.record(z.string(), z.number())
const drawSchema = z.object({ lot: z.string(), credits: z.number() })
const draws = z.array(drawSchema)
const date = z.coerce.date()
const optionalDate = date.optional()
const optionalText = z.string().optional()

/** @description What a reservation keeps on failure, as stored on its row and its hold. */
export const failurePolicySchema = z.union([
	z.enum(['release', 'capture']),
	z.object({ capture: z.number().nonnegative() }),
])

const lotSchema = z.object({
	id: z.string(),
	type: z.string(),
	credits: z.number(),
	remaining: z.number(),
	expired: z.number(),
	createdAt: date,
	expiresAt: optionalDate,
	payment: optionalText,
})

const holdSchema = z.object({
	key: z.string(),
	operation: z.string(),
	createdAt: date,
	meter: optionalText,
	period: optionalText,
	quantity: z.number(),
	included: z.number(),
	periodCredits: z.number(),
	purchasedCredits: z.number(),
	day: z.string(),
	credits: z.number(),
	draws,
	expiresAt: optionalDate,
	onFailure: failurePolicySchema.optional(),
})

const periodSchema = z.object({ credits: z.number(), included: counts })

/** @description Parses a stored `BalanceState` (its JSON form, dates as ISO strings). */
export const balanceStateSchema: z.ZodType<BalanceState> = z.object({
	sequence: z.int().nonnegative(),
	lots: z.array(lotSchema),
	debt: z.number(),
	disputed: z.array(z.string()),
	// Snapshots stored before reviews existed have none held.
	reviewing: z.array(z.string()).default([]),
	holds: z.record(z.string(), holdSchema),
	periods: z.record(z.string(), periodSchema),
	daily: z.record(z.string(), counts),
})

/**
 * @description Identifies the catalog rules a fold depends on (credit types' spend priorities and
 * rounding), so a snapshot knows when it is stale.
 */
export function foldFingerprint(
	catalog: Pick<BillingCatalog, 'creditTypes' | 'integerCredits'>,
): string {
	const types = Object.entries(catalog.creditTypes)
		.toSorted(([left], [right]) => left.localeCompare(right))
		.map(([key, type]) => `${key}:${String(type.priority)}`)
	const parts = ['v3', String(catalog.integerCredits === true), ...types]
	return parts.join('|')
}
