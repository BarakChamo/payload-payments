/** @description Plan entitlement and UTC daily quota for a metered action. */
import type { BillingCatalog } from './catalog.js'

export function actionAccess(
	catalog: BillingCatalog,
	plan: string,
	meter: string,
	used: number,
	quantity: number,
	context: Date | { now: Date; features: Readonly<Record<string, boolean>> },
) {
	const now = context instanceof Date ? context : context.now
	const required = catalog.meters[meter]?.requiresFeature
	const enabled =
		required === undefined ||
		(context instanceof Date
			? catalog.plans[plan]?.features?.includes(required)
			: context.features[required]) === true
	const grant = catalog.plans[plan]?.actions?.[meter]
	const dailyRemaining =
		grant?.dailyLimit === undefined ? null : Math.max(0, grant.dailyLimit - used)
	const resetsAt =
		dailyRemaining === null
			? null
			: new Date(
					Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
				).toISOString()

	if ((catalog.meters[meter]?.gated === true && !grant) || !enabled) {
		return {
			code: 'FEATURE_LOCKED' as const,
			message: 'This feature requires a different plan.',
			dailyRemaining,
			resetsAt,
		}
	}
	if (dailyRemaining !== null && dailyRemaining < quantity) {
		return {
			code: 'QUOTA_EXHAUSTED' as const,
			message: 'The daily quota has been used.',
			dailyRemaining,
			resetsAt,
		}
	}
	return { code: 'AVAILABLE' as const, message: 'Available', dailyRemaining, resetsAt }
}
