/**
 * @description Tax with Stripe Tax, kept inside the Stripe adapter. Every price billing states is a
 * price before tax: pack quotes and synced plan prices are tax-exclusive. With `automaticTax` on,
 * Checkout adds tax on top for packs and subscriptions, and keeps the address it collected on the
 * customer, which renewal invoices are taxed by. Billing never sees tax: the adapter reports the
 * subtotal it quoted, and converts refunds between billing's pre-tax amounts and what Stripe
 * charged, so a refund returns its share of the tax (and is in the currency charged under Adaptive
 * Pricing).
 */

import type { Stripe } from 'stripe'
import { z } from 'zod'

/** @description The Checkout parameters that collect tax, or none when tax is off. */
export function checkoutTax(
	automaticTax: boolean,
): Pick<Stripe.Checkout.SessionCreateParams, 'automatic_tax' | 'customer_update'> {
	return automaticTax
		? { automatic_tax: { enabled: true }, customer_update: { address: 'auto' } }
		: {}
}

/**
 * @description A Checkout payment's two sides: what billing quoted (the subtotal before tax, in the
 * quote's currency) and what Stripe charged (tax included, in the currency charged, which differs
 * when Adaptive Pricing converted it). Refunds convert between them by their ratio.
 */
export interface CheckoutCharge {
	readonly quoted: number
	readonly charged: number
}

/** @description The source amounts of a session Adaptive Pricing converted (legacy API versions). */
const sourceSchema = z.object({ amount_subtotal: z.number() })

/**
 * @description The Checkout charge behind a payment intent. A payment made another way has no
 * session and was charged exactly what billing asked, so its amounts need no conversion.
 */
export async function checkoutCharge(
	stripe: Stripe,
	paymentIntent: string,
): Promise<CheckoutCharge | undefined> {
	const sessions = await stripe.checkout.sessions.list({ payment_intent: paymentIntent, limit: 1 })
	const session = sessions.data[0]
	if (session === undefined) {
		return undefined
	}
	const source = sourceSchema.safeParse(session.currency_conversion)
	const quoted = source.success ? source.data.amount_subtotal : session.amount_subtotal
	return quoted === null || session.amount_total === null
		? undefined
		: { quoted, charged: session.amount_total }
}

/**
 * @description The charged amount for a quoted one: its share of the charge, rounded. Counted from
 * the start of the payment, so a payment's partial refunds add up to its whole charge.
 */
export function chargedFor(charge: CheckoutCharge, quoted: number): number {
	if (quoted >= charge.quoted) {
		return charge.charged
	}
	return charge.quoted === charge.charged
		? quoted
		: Math.round((quoted * charge.charged) / charge.quoted)
}

/** @description The quoted amount for a charged one: the inverse of `chargedFor`, rounded. */
export function quotedFor(charge: CheckoutCharge, charged: number): number {
	if (charged >= charge.charged) {
		return charge.quoted
	}
	return charge.quoted === charge.charged
		? charged
		: Math.round((charged * charge.quoted) / charge.charged)
}
