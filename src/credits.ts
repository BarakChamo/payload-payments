/**
 * @description The catalog's credit rules: the default and bonus credit types, built-in reasons,
 * how credit amounts round (six places, or whole credits), and the cross-field checks on credit
 * types, currencies and offers.
 */

import type { CatalogShape } from './catalog.js'
import { CREDITS } from './catalog-types.js'
import type { BillingCatalog } from './catalog-types.js'

/** @description The implicit credit type of a catalog that declares none. */
export const DEFAULT_CREDIT_TYPE = 'credits'

/** @description Reasons every catalog accepts for credits coming in. */
export const BUILT_IN_REASONS: Readonly<Record<string, string>> = {
	adjustment: 'Adjustment',
	purchase: 'Purchase',
}

/**
 * @description Rounds a credit amount the way the catalog stores it: six places, or whole
 * credits.
 */
export function roundCredits(
	catalog: Pick<BillingCatalog, 'integerCredits'>,
	value: number,
	direction: 'up' | 'down' | 'nearest' = 'nearest',
): number {
	// Whole credits, or six decimal places.
	const scale = catalog.integerCredits === true ? 1 : 1e6
	// Absorb float noise such as 2.0000000001 before choosing a direction.
	const settled = Math.round(value * scale * 1e3) / 1e3
	if (direction === 'up') {
		return Math.ceil(settled) / scale
	}
	return (direction === 'down' ? Math.floor(settled) : Math.round(settled)) / scale
}

const isWhole = (value: number | undefined) => value === undefined || Number.isInteger(value)

/**
 * @description The type paid pack credits and adjustments issue, or undefined when the catalog
 * leaves it ambiguous.
 */
export function defaultTypeOf(catalog: CatalogShape): string | undefined {
	if (catalog.creditTypes === undefined) {
		return catalog.defaultCreditType ?? DEFAULT_CREDIT_TYPE
	}
	if (catalog.defaultCreditType !== undefined) {
		return Object.hasOwn(catalog.creditTypes, catalog.defaultCreditType)
			? catalog.defaultCreditType
			: undefined
	}
	const lasting = Object.entries(catalog.creditTypes).filter(
		([, type]) => type.expiresAfterDays === undefined,
	)
	return lasting.length === 1 ? lasting[0]?.[0] : undefined
}

/** @description Amounts that must be whole when the catalog uses whole credits. */
function fractionalProblems(catalog: CatalogShape): readonly string[] {
	if (catalog.integerCredits !== true) {
		return []
	}
	return [
		...Object.entries(catalog.meters)
			.filter(([, meter]) => !isWhole(meter.credits))
			.map(([key]) => `meter ${key} costs fractional credits`),
		...Object.entries(catalog.plans)
			.filter(([, plan]) => !isWhole(plan.grants[CREDITS]))
			.map(([key]) => `plan ${key} grants fractional credits`),
		...Object.entries(catalog.offers ?? {})
			.filter(([, offer]) => !isWhole(offer.credits))
			.map(([key]) => `offer ${key} costs fractional credits`),
	]
}

/** @description Whether the bonus type, when declared, is a credit type other than the default. */
function bonusTypeProblems(catalog: CatalogShape): readonly string[] {
	const bonus = catalog.bonusCreditType
	const types = catalog.creditTypes ?? { [DEFAULT_CREDIT_TYPE]: {} }
	if (bonus === undefined || (Object.hasOwn(types, bonus) && bonus !== defaultTypeOf(catalog))) {
		return []
	}
	return ['bonusCreditType must name a declared credit type other than the default']
}

/** @description Problems with credit types, currencies, offers and whole credits. */
export function creditProblems(catalog: CatalogShape): readonly string[] {
	return [
		...(defaultTypeOf(catalog) === undefined
			? ['declare a defaultCreditType that names one of the credit types']
			: []),
		...bonusTypeProblems(catalog),
		...(catalog.currencies ?? [])
			.filter((currency, index, all) => all.indexOf(currency) !== index)
			.map((currency) => `currency ${currency} is listed twice`),
		...fractionalProblems(catalog),
		...Object.entries(catalog.offers ?? {})
			.filter(([, offer]) => !Object.hasOwn(catalog.plans, offer.plan))
			.map(([key, offer]) => `offer ${key} grants unknown plan ${offer.plan}`),
	]
}
