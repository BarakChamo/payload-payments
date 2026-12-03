/**
 * @description The public catalog the billing routes serve: a product catalog and its packs on
 * sale.
 */

import { CREDITS, grantLines, keysOf } from './catalog-types.js'
import type { BillingCatalog, CreditPack } from './catalog-types.js'

function catalogEntries<Key extends string, Value>(record: Readonly<Record<Key, Value>>) {
	return keysOf(record).map((key) => [key, record[key]] as const)
}

/** @description Projects a product catalog and the packs on sale into the public billing response. */
export function publicCatalog<
	M extends string,
	P extends string,
	L extends string,
	F extends string,
>(catalog: BillingCatalog<M, P, L, F>, packs: readonly CreditPack[]) {
	return {
		defaultPlan: catalog.freePlan,
		features: catalog.features ?? {},
		creditPacks: packs.map((pack) => ({
			credits: pack.credits,
			key: pack.key,
			label: pack.label,
			price: pack.price,
			grants: grantLines(catalog, pack),
			prices: { ...pack.prices },
		})),
		currency: catalog.currency,
		currencies: [...catalog.currencies],
		converts: catalog.conversion !== undefined,
		creditTypes: Object.entries(catalog.creditTypes).map(([key, type]) => ({
			key,
			label: type.label,
			priority: type.priority,
			expiresAfterDays: type.expiresAfterDays ?? null,
		})),
		offers: Object.entries(catalog.offers).map(([key, offer]) => ({
			key,
			label: offer.label,
			plan: offer.plan,
			durationDays: offer.durationDays,
			credits: offer.credits,
		})),
		integerCredits: catalog.integerCredits === true,
		meters: catalogEntries(catalog.meters).map(([key, meter]) => ({
			billsOverage: meter.overage !== undefined,
			credits: meter.credits,
			key,
			label: meter.label,
			unit: meter.unit,
		})),
		plans: catalogEntries(catalog.plans).map(([key, plan]) => ({
			enrollment: plan.enrollment ?? 'self_serve',
			features: [...(plan.features ?? [])],
			dailyLimits: Object.fromEntries(
				catalogEntries(catalog.meters).flatMap(([meter]) => {
					const limit = plan.actions?.[meter]?.dailyLimit
					return limit === undefined ? [] : [[meter, limit]]
				}),
			),
			actions: catalogEntries(catalog.meters)
				.filter(
					([name, meter]) =>
						(meter.gated !== true || plan.actions?.[name] !== undefined) &&
						(meter.requiresFeature === undefined ||
							plan.features?.includes(meter.requiresFeature) === true),
				)
				.map(([name]) => name),
			accounts: [...(plan.accounts ?? catalog.accounts)],
			credits: plan.grants[CREDITS] ?? 0,
			grants: Object.fromEntries(
				Object.entries<number | undefined>(plan.grants).filter(
					(entry): entry is [string, number] => entry[1] !== undefined,
				),
			),
			key,
			label: plan.label,
			limits: plan.limits,
			price: plan.price ?? null,
		})),
	}
}
