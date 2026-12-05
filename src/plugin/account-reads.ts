import type { Endpoint } from 'payload'

import { sells } from '../gateway/index.js'
import type { PaymentGateway } from '../gateway/index.js'
import { accountsResponseSchema, publicCatalog } from '../http.js'
import type { AccountsResponse } from '../http.js'
/** @description Session-scoped billing reads and the anonymous product catalog. */
import { actionAccess, allocate, planTransition } from '../index.js'
import type { BillingCatalog } from '../index.js'
import { membershipsOf } from './accounts.js'
import { balanceOf } from './ledger.js'
import { packsOnSale } from './packs.js'
import { accountsOf } from './ports.js'
import type { SubscriptionProvider } from './subscription-provider.js'

/**
 * @description Whether the account's balance pays for `quantity` units of a meter now: the server's
 * availability code, with what a refusal needed. `canBillOverage` lets a subscription that bills
 * overage pay past the credits.
 */
export function meterAvailability(
	catalog: BillingCatalog,
	balance: Awaited<ReturnType<typeof balanceOf>>,
	meter: string,
	quantity = 1,
	canBillOverage = false,
) {
	const access = actionAccess(
		catalog,
		balance.plan.plan,
		meter,
		balance.daily[meter] ?? 0,
		quantity,
		{
			now: new Date(),
			features: balance.access.features,
		},
	)
	const cost = allocate(catalog, {
		creditGrant: balance.plan.confirmedCredits,
		plan: balance.plan.plan,
		meter,
		quantity,
		used: balance.used,
		lots: balance.lots,
		canBillOverage,
	})
	if (access.code === 'AVAILABLE' && !cost.ok) {
		return { ...access, code: cost.error.code, message: cost.error.message }
	}
	return access
}

export function accountReads(
	catalog: BillingCatalog,
	subscriptions: SubscriptionProvider | undefined,
	gateways: readonly PaymentGateway[] = [],
): Endpoint[] {
	return [
		{
			method: 'get',
			path: '/catalog',
			handler: async (request) =>
				Response.json(publicCatalog(catalog, await packsOnSale(request.payload, catalog))),
		},
		{
			handler: async (request) => {
				const session = await accountsOf(request.payload).session(request.payload, request.headers)
				if (!session) {
					return Response.json(
						{ error: { code: 'UNAUTHENTICATED', message: 'Sign in to see billing.' } },
						{ status: 401 },
					)
				}
				const { user } = session
				const selected = session.activeAccountId
				const memberships = await membershipsOf(request.payload, catalog, user)
				const payer =
					selected === null
						? memberships.find((member) => member.type === 'personal')
						: memberships.find((member) => member.id === selected)
				if (selected !== null && !payer) {
					return Response.json(
						{ error: { code: 'NOT_A_MEMBER', message: 'Select an account you belong to.' } },
						{ status: 403 },
					)
				}
				const [packs, accounts] = await Promise.all([
					packsOnSale(request.payload, catalog),
					Promise.all(
						memberships.map(async (membership) => {
							const balance = await balanceOf(
								request.payload,
								catalog,
								membership.id,
								new Date(),
								false,
							)
							return {
								actions: Object.fromEntries(
									Object.keys(catalog.meters).map((meter) => [
										meter,
										meterAvailability(catalog, balance, meter),
									]),
								),
								scheduledChange:
									balance.plan.scheduledChange === undefined
										? null
										: {
												plan: balance.plan.scheduledChange.plan,
												effectiveAt: balance.plan.scheduledChange.at.toISOString(),
											},
								heldCredits: balance.heldCredits,
								balances: balance.balances.map((entry) => ({
									...entry,
									nextExpiry:
										entry.nextExpiry === null
											? null
											: {
													at: entry.nextExpiry.at.toISOString(),
													credits: entry.nextExpiry.credits,
												},
								})),
								debt: balance.debt,
								spendableCredits: balance.remaining.credits + balance.purchased,
								includedGrant:
									balance.plan.confirmedCredits ??
									catalog.plans[balance.plan.plan]?.grants['credits'] ??
									0,
								canManage: membership.canManage,
								history: [...balance.history],
								id: membership.id,
								limits: balance.access.limits,
								features: balance.access.features,
								accessGrants: balance.access.accessGrants,
								eligiblePlans: Object.keys(catalog.plans).filter(
									(target) =>
										planTransition(catalog, balance.plan.plan, target, membership.type) !== null,
								),
								name: membership.name,
								periodEnd: balance.period.end.toISOString(),
								paidThrough:
									balance.plan.status === 'active'
										? (balance.plan.subscription?.end.toISOString() ?? null)
										: null,
								trialEnd: balance.plan.trialEnd,
								cancelsAt: balance.plan.cancelsAt,
								plan: balance.plan.plan,
								purchased: balance.purchased,
								remaining: balance.remaining,
								role: membership.role,
								status: balance.plan.status,
								type: membership.type,
							}
						}),
					),
				])
				return Response.json(
					accountsResponseSchema.parse({
						payerId: payer?.id ?? null,
						accountTypes: [...catalog.accounts],
						accounts,
						catalog: publicCatalog(catalog, packs),
						subscriptions:
							subscriptions === undefined
								? null
								: { provider: subscriptions.name, portal: subscriptions.openPortal !== undefined },
						providers: gateways.map((gateway) => ({
							name: gateway.provider,
							currencies: catalog.currencies.filter((currency) => sells(gateway, currency)),
						})),
					} satisfies AccountsResponse),
				)
			},
			method: 'get',
			path: '/accounts',
		},
	]
}
