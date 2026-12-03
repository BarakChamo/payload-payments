/**
 * @description Plan changes on a live subscription: billing decides whether the change is allowed and
 * what credits it adds, seals the provider's price into a quote, and on confirmation hands the
 * sealed price back to the provider to apply. Undo removes a scheduled change or cancellation.
 */

import type { Payload } from 'payload'

import type { PlanQuote } from '../changes.js'
import { currentPeriod, planTransition } from '../index.js'
import type { BillingCatalog } from '../index.js'
import type { Account } from './accounts.js'
import { ChangeUnavailableError, quoteExpiry, quoteSecret, seal, sign, unseal } from './quote.js'
import type { PlanChanges, SubscriptionProvider } from './subscription-provider.js'
import { subscriptionOf } from './subscription-records.js'
import type { SubscriptionRecord } from './subscription-records.js'

/** @description What a confirmed change or an undo reports to the caller. */
export interface ChangeResult {
	readonly status: 'pending_payment' | 'applied' | 'scheduled' | 'restored'
	readonly url: string | null
}

/**
 * @description The account's live subscription at this provider.
 *
 * @throws { ChangeUnavailableError } When there is none.
 */
async function liveSubscription(
	payload: Payload,
	provider: SubscriptionProvider,
	account: Account,
): Promise<SubscriptionRecord> {
	const subscription = await subscriptionOf(payload, account.id, ['active', 'trialing'])
	if (subscription?.provider !== provider.name) {
		throw new ChangeUnavailableError('An active subscription is required.')
	}
	return subscription
}

/** @description Credits an immediate upgrade adds for the rest of the current credit window. */
function additionalCredits(
	catalog: BillingCatalog,
	subscription: SubscriptionRecord,
	target: string,
	at: Date,
	period: { readonly start: Date; readonly end: Date },
): number {
	const window = currentPeriod(at, { ...period, annual: subscription.annual })
	const fraction =
		(window.end.getTime() - at.getTime()) / (window.end.getTime() - window.start.getTime())
	const diff =
		(catalog.plans[target]?.grants['credits'] ?? 0) -
		(catalog.plans[subscription.plan]?.grants['credits'] ?? 0)
	return Math.round(Math.max(0, diff) * fraction * 1e6) / 1e6
}

/** @description Previews, confirms and undoes plan changes through a provider's changes. */
export function planChanges(
	catalog: BillingCatalog,
	provider: SubscriptionProvider,
	changes: PlanChanges,
) {
	/** @throws { ChangeUnavailableError } When the account may not take the change now. */
	async function preview(payload: Payload, account: Account, target: string): Promise<PlanQuote> {
		const subscription = await liveSubscription(payload, provider, account)
		const policy = planTransition(catalog, subscription.plan, target, account.type)
		if (policy === null) {
			throw new ChangeUnavailableError('Choose a plan offered to this account.')
		}
		const time = Math.floor(Date.now() / 1000)
		const at = new Date(time * 1000)
		const change = { kind: policy.kind, timing: policy.timing, plan: target }
		const price = await changes.price({ payload, account, subscription, change, at })
		const immediate = policy.timing === 'immediate'
		return {
			kind: policy.kind,
			plan: target,
			currency: price.currency,
			amountDue: price.amountDue,
			additionalCredits: immediate
				? additionalCredits(catalog, subscription, target, at, price.period)
				: 0,
			effectiveAt: (immediate ? at : price.period.end).toISOString(),
			expiresAt: quoteExpiry(time).toISOString(),
			token: seal(
				{
					account: account.id,
					provider: provider.name,
					subscription: subscription.reference,
					plan: target,
					kind: policy.kind,
					timing: policy.timing,
					time,
					amount: price.amountDue,
					binding: price.binding,
				},
				quoteSecret(payload.secret),
			),
		}
	}

	/** @throws { ChangeUnavailableError } When the quote no longer matches the subscription. */
	async function confirm(payload: Payload, account: Account, token: string): Promise<ChangeResult> {
		const secret = quoteSecret(payload.secret)
		const quote = unseal(token, secret)
		const subscription = await liveSubscription(payload, provider, account)
		if (
			quote.account !== account.id ||
			quote.provider !== provider.name ||
			quote.subscription !== subscription.reference
		) {
			throw new ChangeUnavailableError('The subscription changed. Request a new preview.')
		}
		const policy = planTransition(catalog, subscription.plan, quote.plan, account.type)
		if (policy?.timing !== quote.timing || policy.kind !== quote.kind) {
			throw new ChangeUnavailableError('Plan eligibility changed. Request a new preview.')
		}
		return changes.apply({
			payload,
			account,
			subscription,
			change: { kind: quote.kind, timing: quote.timing, plan: quote.plan },
			pricedAt: new Date(quote.time * 1000),
			amountDue: quote.amount,
			binding: quote.binding,
			key: sign(token, secret),
		})
	}

	/** @throws { ChangeUnavailableError } When there is nothing scheduled to undo. */
	async function undo(payload: Payload, account: Account): Promise<ChangeResult> {
		const subscription = await liveSubscription(payload, provider, account)
		await changes.undo({ payload, account, subscription })
		return { status: 'restored', url: null }
	}

	return { preview, confirm, undo }
}
