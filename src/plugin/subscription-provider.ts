/**
 * @description The seam between billing and the provider that bills subscriptions. Billing decides
 * who may subscribe, to which plan, whether a trial applies, and whether a plan change is allowed;
 * the provider takes the money: a hosted checkout, an optional customer portal, pricing and
 * applying plan changes on a live subscription, and metered overage. It reports what happened
 * through the subscription and paid-period operations, from the notices billing hands it.
 * Stripe is one adapter (`payload-payments/stripe`); the test host has a deterministic one.
 */

import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import type { GatewayError, Notice, NoticeError } from '../gateway/index.js'
import type { Account } from './accounts.js'
import type { SubscriptionRecord } from './subscription-records.js'

/** @description A plan change billing allows: its direction and when it takes effect. */
export interface PlanChange {
	readonly kind: 'upgrade' | 'downgrade' | 'cancel' | 'switch'
	readonly timing: 'immediate' | 'renewal'
	/** @description The plan the account moves to; the free plan for a cancellation. */
	readonly plan: string
}

/** @description What a change on a live subscription costs, and what its confirmation must find. */
export interface ChangePrice {
	readonly currency: string
	/** @description Charged now, in the currency's minor unit; zero for changes at renewal. */
	readonly amountDue: number
	/** @description The subscription's current billing period. */
	readonly period: { readonly start: Date; readonly end: Date }
	/**
	 * @description Provider state the change was priced against, such as the current price and period
	 * end. Billing seals it into the quote and hands it back on confirmation, where the provider
	 * refuses the change if the subscription has moved on.
	 */
	readonly binding: Readonly<Record<string, string | number | null>>
}

/** @description What a confirmed change did. */
export interface ChangeOutcome {
	readonly status: 'pending_payment' | 'applied' | 'scheduled'
	/** @description Where the customer completes a payment the change needs, if any. */
	readonly url: string | null
}

/** @description A change billing allowed, on the account's live subscription. */
export interface ChangeInput {
	readonly payload: Payload
	readonly account: Account
	readonly subscription: SubscriptionRecord
	readonly change: PlanChange
}

/**
 * @description Plan changes on a live subscription. Each throws `ChangeUnavailableError` with a
 * message safe to show when the subscription cannot take the change now.
 */
export interface PlanChanges {
	readonly price: (input: ChangeInput & { readonly at: Date }) => Promise<ChangePrice>
	/**
	 * @description Applies a change priced at `pricedAt`, if the subscription still matches
	 * `binding` and still costs `amountDue`. `key` is stable per quote, for provider idempotency.
	 */
	readonly apply: (
		input: ChangeInput & {
			readonly pricedAt: Date
			readonly amountDue: number
			readonly binding: ChangePrice['binding']
			readonly key: string
		},
	) => Promise<ChangeOutcome>
	/** @description Removes a scheduled change or cancellation. */
	readonly undo: (input: Omit<ChangeInput, 'change'>) => Promise<void>
}

/** @description A subscription provider adapter. */
export interface SubscriptionProvider {
	/** @description Recorded on each subscription; lower snake case. */
	readonly name: string
	/**
	 * @description Starts a hosted checkout subscribing the account to a paid plan, with `trialDays`
	 * of free trial when above zero. The provider reports the subscription once it exists.
	 */
	readonly startCheckout: (input: {
		readonly payload: Payload
		readonly account: Account
		readonly plan: string
		readonly annual: boolean
		readonly trialDays: number
		readonly returnUrl: string
	}) => Promise<Result<{ readonly url: string }, GatewayError>>
	/** @description A hosted page where a manager updates payment details and sees invoices. */
	readonly openPortal?: (input: {
		readonly payload: Payload
		readonly account: Account
		readonly returnUrl: string
	}) => Promise<Result<{ readonly url: string }, GatewayError>>
	readonly changes?: PlanChanges
	/**
	 * @description Bills usage the account's credits could not cover on its next invoice. `key` is
	 * the ledger key, unique per debit, for provider idempotency.
	 */
	readonly reportUsage?: (input: {
		readonly payload: Payload
		readonly account: Account
		readonly subscription: SubscriptionRecord
		readonly meter: string
		readonly quantity: number
		readonly key: string
	}) => Promise<void>
	/**
	 * @description Applies a notice the provider posted to `<basePath>/providers/<name>/webhook`
	 * that its payment gateway (if it has one) did not recognise as a payment. It verifies the
	 * notice itself; an unverified notice is refused with nothing applied.
	 */
	readonly receiveNotice?: (payload: Payload, notice: Notice) => Promise<Result<void, NoticeError>>
	/** @description Keeps the provider's customer in step when a billing account is renamed. */
	readonly accountRenamed?: (payload: Payload, account: Account) => Promise<void>
}
