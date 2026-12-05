/**
 * @description Creates the catalog's Stripe products, prices, meters and customer portal
 * configuration, idempotently: what already exists by lookup key is left alone, so running it again
 * creates nothing. Run it once per Stripe account (sandbox and live) and after a plan's price
 * changes: `STRIPE_SECRET_KEY=sk_test_... npx tsx examples/stripe-subscriptions/src/sync.ts`.
 */

import { stripeClient, syncStripeCatalog } from 'payload-payments/stripe'

import { catalog } from './catalog.js'

const secretKey = process.env['STRIPE_SECRET_KEY']
if (secretKey === undefined || secretKey === '') {
	throw new Error('Set STRIPE_SECRET_KEY to sync the catalog.')
}

const created = await syncStripeCatalog(stripeClient({ secretKey }), catalog)
process.stdout.write(
	`Stripe catalog synced: ${String(created.products.length)} products, ${String(created.prices.length)} prices, ${String(created.meters.length)} meters created.\n`,
)
