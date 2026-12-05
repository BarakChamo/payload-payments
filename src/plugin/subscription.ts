/**
 * @description An account's effective plan: paid coverage its provider reported, or a current trial
 * on its subscription, with any cancellation or change scheduled for later.
 */

import type { Payload, PayloadRequest } from 'payload'

import type { BillingCatalog } from '../index.js'
import { inOrder } from './entries.js'
import { paidAccess } from './paid-periods.js'
import { subscriptionOf } from './subscription-records.js'

/** @description The account's current plan and, when paid, its subscription period. */
export interface PlanState {
	/** @description A plan change waiting for a later date. */
	readonly scheduledChange: { readonly plan: string; readonly at: Date } | undefined
	readonly confirmedCredits?: number
	readonly trialEnd: string | null
	readonly cancelsAt: string | null
	readonly plan: string
	readonly status: string
	readonly subscription:
		| { readonly start: Date; readonly end: Date; readonly annual: boolean }
		| undefined
}

/** @description The account's effective plan at `now`; the free plan when nothing is paid. */
export async function planOf(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	now = new Date(),
	req?: PayloadRequest,
): Promise<PlanState> {
	const [row, paid] = await inOrder(req, [
		async () => subscriptionOf(payload, accountId, ['active', 'trialing', 'past_due'], req),
		async () => paidAccess(payload, catalog, accountId, now, req),
	])
	const dates = {
		scheduledChange: row?.scheduledChange,
		trialEnd: null,
		cancelsAt: row?.cancelAt?.toISOString() ?? null,
	}
	if (
		row?.status === 'trialing' &&
		row.trialEnd &&
		row.trialEnd > now &&
		row.periodStart &&
		catalog.plans[row.plan]
	) {
		return {
			...dates,
			plan: row.plan,
			status: 'trialing',
			trialEnd: row.trialEnd.toISOString(),
			subscription: { start: row.periodStart, end: row.trialEnd, annual: false },
		}
	}
	if (paid && catalog.plans[paid.plan]) {
		return {
			...dates,
			plan: paid.plan,
			status: 'active',
			confirmedCredits: paid.credits,
			subscription: paid.subscription,
		}
	}
	return {
		plan: catalog.freePlan,
		scheduledChange: undefined,
		status: 'free',
		trialEnd: null,
		cancelsAt: null,
		subscription: undefined,
	}
}
