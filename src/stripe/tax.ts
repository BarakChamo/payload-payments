/**
 * @description Tax with Stripe Tax, kept inside the Stripe adapter. Every price billing states is a
 * price before tax: pack quotes and synced plan prices are tax-exclusive. With `automaticTax` on,
 * Checkout adds tax on top for packs and subscriptions, and keeps the address it collected on the
 * customer, which renewal invoices are taxed by. Billing never sees tax: the adapter reports the
 * subtotal it quoted.
 */

import type { Stripe } from 'stripe'

/** @description The Checkout parameters that collect tax, or none when tax is off. */
export function checkoutTax(automaticTax: boolean): Pick<
	Stripe.Checkout.SessionCreateParams,
	'automatic_tax' | 'customer_update'
> {
	return automaticTax
		? { automatic_tax: { enabled: true }, customer_update: { address: 'auto' } }
		: {}
}
