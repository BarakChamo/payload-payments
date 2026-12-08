# Stripe

The Stripe adapter is built only on the plugin's public APIs and returns both a payment gateway for packs and a subscription provider for plans, sharing one client and one webhook.

[[src/stripe/index.ts#stripeBilling]] makes no request when built; [[src/stripe/index.ts#stripeClient]] defaults to a 20 s timeout and one network retry, which is safe because billing's writes carry idempotency keys. Either provider may be used alone. The user guide is [[docs/stripe.md]].

## Payment gateway

[[src/stripe/payments.ts#stripePaymentGateway]] opens Checkout sessions in `payment` mode with one inline, tax-exclusive line item and billing's reference in metadata, and decides them by retrieving the session.

The payment intent id is the `providerRef`. Under Adaptive Pricing the lookup reports the amount in the session's source currency, so the payment matches billing's quote; a paid session that does not say what it charged is treated as invalid and looked up later. Disputes are decided by the dispute's current state read from Stripe, so out-of-order events apply correctly.

## Tax

With `automaticTax`, Stripe Tax adds tax on top of prices at Checkout; billing's quote, grant check and refunds work on the pre-tax subtotal.

[[src/stripe/tax.ts]] converts between the quoted amount and what was charged ([[src/stripe/tax.ts#chargedFor]], [[src/stripe/tax.ts#quotedFor]]), so a partial refund is sent in the charged currency and amount.

## Shared webhook

Both providers share `<base>/providers/stripe/webhook`: the gateway verifies each event and classifies it, and everything not about a pack payment is handed to the subscription provider.

[[src/stripe/payments.ts#verifiedEvent]] verifies signatures. Checkout sessions without billing's metadata are ignored. The subscription side ([[src/stripe/subscription-notices.ts#subscriptionNotices]]) verifies again and records subscriptions, schedules and paid invoices ([[src/stripe/invoices.ts#recordPaidInvoice]]).

## Subscription provider

[[src/stripe/subscriptions.ts#stripeSubscriptions]] implements checkout, the customer portal, plan changes via [[src/stripe/plan-changes.ts#stripePlanChanges]], invoices and meter-based overage.

Customers are created on first checkout and stored in `billing-customers` ([[src/stripe/customers.ts#customerResolver]]); subscriptions are matched to accounts through them.

## Catalog sync

[[src/stripe/catalog.ts#syncStripeCatalog]] creates the Stripe products, prices, meters and portal configuration the catalog needs, and never deletes anything.

It computes a desired state ([[src/stripe/catalog.ts#desiredStripeCatalog]]) and a plan of changes ([[src/stripe/catalog.ts#planStripeChanges]]) keyed by catalog-id lookup keys. The portal configuration ([[src/stripe/portal.ts#syncPortalConfiguration]]) turns plan switching off so plan changes go through billing's quotes ([[subscriptions#Plan-change quotes]]). Stripe cannot filter configurations by metadata server-side, so the `billing_catalog` tag is matched client-side after listing.

## Webhook endpoint checks

[[src/stripe/webhooks.ts#checkStripeWebhook]] reports and repairs the events an endpoint subscribes to against [[src/stripe/webhooks.ts#STRIPE_WEBHOOK_EVENTS]], but never creates or deletes an endpoint.

Stripe shows a new endpoint's signing secret only once, and storing it belongs to the host, not a sync script. Repairs only add events, keeping the sync's never-delete rule. This decision is recorded in `.trail/learnings/`.
