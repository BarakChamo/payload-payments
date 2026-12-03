/**
 * @description Credit packs: one-off purchases of credits, either declared in the catalog by
 * product code or managed by admins as data. A pack issues one lot per credit type it grants: the
 * `credits` + `bonus` shorthand issues the catalog's default and bonus types, and explicit `grants`
 * issue any mix of the catalog's types. It sells for a price in the primary currency and optional
 * price points in further currencies. `parseCreditPack` checks a pack against the catalog's rules
 * and normalizes both forms to grants by credit type.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { z } from 'zod'

import { creditPackInputSchema } from './catalog-types.js'
import type { BillingCatalog, CreditPack } from './catalog-types.js'
import { roundCredits } from './credits.js'

export type { CreditPackInput } from './catalog-types.js'
type ParsedInput = z.infer<typeof creditPackInputSchema>

/** @description A pack the catalog cannot sell; the message names every problem and is safe to show. */
export interface PackError {
	readonly code: 'INVALID_PACK'
	readonly message: string
}

/** @description The catalog rules a pack is checked against. */
export type PackRules = Pick<
	BillingCatalog,
	| 'currency'
	| 'currencies'
	| 'creditTypes'
	| 'defaultCreditType'
	| 'bonusCreditType'
	| 'integerCredits'
>

/** @description The total of a pack's amounts. */
function sum(values: readonly number[]): number {
	return values.reduce((total, value) => total + value, 0)
}

/** @description The lots a pack issues by credit type, from explicit grants or the shorthand. */
function grantsOf(rules: PackRules, pack: ParsedInput): Readonly<Record<string, number>> {
	if (pack.grants !== undefined) {
		return pack.grants
	}
	const bonus = pack.bonus ?? 0
	return {
		[rules.defaultCreditType]: pack.credits ?? 0,
		...(bonus > 0 && rules.bonusCreditType !== undefined ? { [rules.bonusCreditType]: bonus } : {}),
	}
}

/**
 * @description What is wrong with how a well-formed pack states its credits. Beside `grants`, a
 * `credits` total is accepted only when it matches them, so a parsed pack parses again unchanged.
 */
function amountProblems(rules: PackRules, pack: ParsedInput): readonly string[] {
	if (pack.grants === undefined) {
		const noBonusType = (pack.bonus ?? 0) > 0 && rules.bonusCreditType === undefined
		return [
			...(pack.credits === undefined ? ['credits: a pack issues credits or grants'] : []),
			...(noBonusType ? ['this catalog issues no bonus credits'] : []),
		]
	}
	const types = Object.keys(pack.grants)
	const total = roundCredits(rules, sum(Object.values(pack.grants)))
	return [
		...(pack.bonus === undefined ? [] : ['state a bonus or grants, not both']),
		...(pack.credits === undefined || pack.credits === total
			? []
			: ['credits must equal the total of grants when both are stated']),
		...(types.length === 0 ? ['grants: a pack issues at least one credit type'] : []),
		...types
			.filter((type) => !Object.hasOwn(rules.creditTypes, type))
			.map((type) => `grants: ${type} is not a credit type of this catalog`),
	]
}

/** @description What is wrong with a well-formed pack under the catalog's rules. */
function packProblems(rules: PackRules, pack: ParsedInput): readonly string[] {
	const prices = Object.entries(pack.prices ?? {})
	// A parsed pack lists its primary price too; that entry must repeat `price` exactly.
	const disagreeing = prices.filter(
		([currency, amount]) => currency === rules.currency && amount !== pack.price,
	)
	const foreign = prices.filter(([currency]) => !rules.currencies.includes(currency))
	// Issuing refuses amounts the catalog would round, so a pack must not sell one.
	const amounts = [...Object.values(pack.grants ?? {}), pack.credits ?? 0, pack.bonus ?? 0]
	const unstorable = amounts.some((value) => roundCredits(rules, value) !== value)
	const precision =
		rules.integerCredits === true
			? 'this catalog uses whole credits'
			: 'credits have at most six decimal places'
	return [
		...amountProblems(rules, pack),
		...foreign.map(([currency]) => `${currency} is not a currency of this catalog`),
		...disagreeing.map(([currency]) => `the ${currency} price must equal price`),
		...(unstorable ? [precision] : []),
	]
}

/**
 * @description Parses a pack and checks it against the catalog: it states its credits as the
 * `credits` + `bonus` shorthand or as explicit `grants` of declared credit types; a bonus needs
 * the catalog's bonus credit type; explicit prices must be in its further currencies; and amounts
 * must be ones the catalog stores exactly (whole credits, or six decimal places). The parsed pack's
 * `credits` is the total across its grants.
 *
 * @example
 * 	parseCreditPack(catalog, { key: 'boost', label: 'Boost', credits: 250, bonus: 50, price: 500 })
 * 	parseCreditPack(catalog, { key: 'bundle', label: 'Bundle', grants: { coins: 100, gems: 5 }, price: 900 })
 */
export function parseCreditPack(rules: PackRules, input: unknown): Result<CreditPack, PackError> {
	const parsed = creditPackInputSchema.safeParse(input)
	const problems = parsed.success
		? packProblems(rules, parsed.data)
		: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
	if (!parsed.success || problems.length > 0) {
		return err({ code: 'INVALID_PACK', message: problems.join('; ') })
	}
	const { key, label, price, prices, sortOrder } = parsed.data
	const grants = grantsOf(rules, parsed.data)
	const total = sum(Object.values(grants))
	return ok({
		key,
		label,
		credits: roundCredits(rules, total),
		grants,
		price,
		prices: { ...prices, [rules.currency]: price },
		sortOrder: sortOrder ?? 0,
	})
}
