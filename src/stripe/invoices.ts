/**
 * @description Paid Stripe invoices as paid periods: each catalog plan line of a paid subscription
 * invoice becomes one paid period, keyed by the line, so a redelivered or partly applied invoice
 * records each line once.
 */

import type { Payload } from 'payload'
import type { Stripe } from 'stripe'

import type { BillingCatalog } from '../index.js'
import { accountOfCustomer, recordPaidPeriod } from '../plugin/index.js'
import { PROVIDER } from './customers.js'

/** @description The Stripe product a catalog plan is sold under. */
const planProduct = (catalog: BillingCatalog, plan: string) => `${catalog.id}_plan_${plan}`

/** @description The catalog plan a Stripe product sells, if any. */
export function planOfProduct(catalog: BillingCatalog, product: unknown): string | undefined {
	return Object.keys(catalog.plans).find((key) => product === planProduct(catalog, key))
}

/** @description A paid invoice line's plan, or null when it pays for nothing billing grants. */
function invoicePlan(catalog: BillingCatalog, line: Stripe.InvoiceLineItem) {
	const details = line.pricing?.price_details
	const plan = planOfProduct(catalog, details?.product)
	const source = line.parent?.subscription_item_details ?? line.parent?.invoice_item_details
	if (
		plan === undefined ||
		!source ||
		source.proration_details?.credited_items ||
		line.amount < 0 ||
		line.period.end <= line.period.start
	) {
		return null
	}
	const price = details?.price
	if (typeof price !== 'object') {
		throw new TypeError('Paid invoice lacked its expanded plan price.')
	}
	return { plan, annual: price.recurring?.interval === 'year', proration: source.proration }
}

/** @description The account a paid invoice bills. */
async function invoiceAccount(payload: Payload, invoice: Stripe.Invoice): Promise<string> {
	const customer = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
	if (typeof customer !== 'string' || customer.length === 0) {
		throw new TypeError('Paid invoice requires a customer id.')
	}
	const account = await accountOfCustomer(payload, PROVIDER, customer)
	if (account === undefined) {
		// Billing creates every customer before its first checkout; Stripe redelivers until it lands.
		throw new Error('Paid invoice has no billing account yet.')
	}
	return account
}

/**
 * @description Records every catalog subscription line of a paid invoice once, including replay
 * after partial failure.
 */
export async function recordPaidInvoice(
	payload: Payload,
	catalog: BillingCatalog,
	stripe: Stripe,
	invoice: Stripe.Invoice,
): Promise<void> {
	if (invoice.status !== 'paid' || !invoice.parent?.subscription_details) {
		return
	}
	const account = await invoiceAccount(payload, invoice)
	for await (const line of stripe.invoices.listLineItems(invoice.id, {
		limit: 100,
		expand: ['data.pricing.price_details.price'],
	})) {
		const item = invoicePlan(catalog, line)
		const subscription =
			line.parent?.subscription_item_details?.subscription ??
			line.parent?.invoice_item_details?.subscription
		if (item !== null) {
			if (typeof subscription !== 'string') {
				throw new TypeError('Paid line requires a subscription id.')
			}
			await recordPaidPeriod(payload, catalog, {
				key: line.id,
				account,
				subscription,
				...item,
				start: new Date(line.period.start * 1000),
				end: new Date(line.period.end * 1000),
			})
		}
	}
}
