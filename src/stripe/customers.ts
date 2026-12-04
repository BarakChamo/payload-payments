/**
 * @description Stripe customers for billing accounts: one per account, created on first checkout
 * and recorded in billing's customer collection, so webhooks map a customer back to its account
 * without the host's account collection.
 */

import type { Payload } from 'payload'
import type { Stripe } from 'stripe'

import { customerRefOf, saveCustomerRef } from '../plugin/index.js'
import type { Account } from '../plugin/index.js'

/** @description The provider name Stripe payments, subscriptions and customers record. */
export const PROVIDER = 'stripe'

/** @description The account's Stripe customer, created and recorded on first use. */
export function customerResolver(stripe: Stripe) {
	return async (payload: Payload, account: Account): Promise<string> => {
		const existing = await customerRefOf(payload, PROVIDER, account.id)
		if (existing !== undefined) {
			return existing
		}
		// No idempotency key: account ids repeat across databases sharing one Stripe account, so a
		// key built from one would hand this account another database's customer. Two first
		// checkouts at once leave one unused customer, and the first recorded is the account's.
		const customer = await stripe.customers.create({
			metadata: { billingAccount: account.id },
			name: account.name,
		})
		await saveCustomerRef(payload, PROVIDER, account.id, customer.id)
		return customer.id
	}
}
