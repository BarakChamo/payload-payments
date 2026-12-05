/**
 * @description Sets up a Stripe account for billing, idempotently: the catalog's products, prices
 * and meters (what already exists by lookup key is left alone), billing's customer portal
 * configuration, and, given the app's origin, a check of its webhook endpoint. Run it once per
 * Stripe account (sandbox and live) and after a plan's price changes:
 * `STRIPE_SECRET_KEY=sk_test_... APP_ORIGIN=https://app.example.com npx tsx
 * examples/stripe-subscriptions/src/sync.ts`. Add `--fix` to subscribe an existing endpoint to the
 * events it misses. Nothing is ever deleted, and no endpoint is created: Stripe shows a new
 * endpoint's signing secret only once, so create it in the Dashboard or with the Stripe CLI and
 * keep the secret in your environment.
 */

import {
	checkStripeWebhook,
	stripeClient,
	stripeWebhookUrl,
	syncStripeCatalog,
} from 'payload-payments/stripe'

import { catalog } from './catalog.js'

const secretKey = process.env['STRIPE_SECRET_KEY']
if (secretKey === undefined || secretKey === '') {
	throw new Error('Set STRIPE_SECRET_KEY to sync the catalog.')
}
const stripe = stripeClient({ secretKey })

const created = await syncStripeCatalog(stripe, catalog)
process.stdout.write(
	`Stripe catalog synced: ${String(created.products.length)} products, ${String(created.prices.length)} prices, ${String(created.meters.length)} meters created; portal configuration ${created.portalConfiguration ?? 'skipped'}.\n`,
)

const origin = process.env['APP_ORIGIN']
if (origin === undefined || origin === '') {
	process.stdout.write('Set APP_ORIGIN to check the webhook endpoint too.\n')
} else {
	const url = stripeWebhookUrl(origin)
	// The example holds payments on early fraud warnings, so the optional event is needed too.
	const check = await checkStripeWebhook(stripe, url, {
		fix: process.argv.includes('--fix'),
		optional: true,
	})
	const report = check.found
		? `Webhook ${url}: ${check.enabled ? 'enabled' : 'DISABLED'}; missing ${[...check.missing, ...check.missingOptional].join(', ') || 'nothing'}${check.added.length > 0 ? `; added ${check.added.join(', ')}` : ''}.\n`
		: `No webhook endpoint at ${url}: create one in Stripe for STRIPE_WEBHOOK_EVENTS.\n`
	process.stdout.write(report)
}
