/**
 * @description Determine whether an account can select a target plan and when Stripe should apply
 * it.
 */
import { planAccounts } from './catalog.js'
import type { AccountType, BillingCatalog } from './catalog.js'

function direction(old: number, next: number) {
	if (old === next) {
		return 'switch'
	}
	return next > old ? 'upgrade' : 'downgrade'
}

export function planTransition(
	catalog: BillingCatalog,
	source: string,
	target: string,
	type: AccountType,
) {
	const plan = catalog.plans[target]
	if (
		!Object.hasOwn(catalog.plans, target) ||
		!plan ||
		source === target ||
		plan.enrollment === 'invite' ||
		!planAccounts(catalog, target).includes(type)
	) {
		return null
	}
	const old = catalog.plans[source]?.price?.monthly ?? 0
	const next = plan.price?.monthly ?? 0
	const kind = target === catalog.freePlan ? 'cancel' : direction(old, next)
	const timing =
		catalog.transitions?.[source]?.[target] ??
		(kind === 'cancel' || kind === 'downgrade' ? 'renewal' : 'immediate')
	if (timing === 'blocked') {
		return null
	}
	return { kind, timing } as const
}
