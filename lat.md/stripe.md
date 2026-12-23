# Stripe

The Stripe adapter is built only on the plugin's public APIs and returns both a payment gateway for
packs and a subscription provider for plans, sharing one client and one webhook.

[[src/stripe/index.ts#stripeBilling]] makes no request when built;
[[src/stripe/index.ts#stripeClient]] defaults to a 20 s timeout and one network retry. Retries are
safe: billing passes idempotency keys where it has them, and the Stripe SDK adds its own key to
every POST it sends, so a retried create is deduplicated too. Either provider may be used alone. The
user guide is [[docs/stripe.md]].

## Payment gateway

[[src/stripe/payments.ts#stripePaymentGateway]] opens Checkout sessions in `payment` mode with one
inline, tax-exclusive line item and billing's reference in metadata, and decides them by retrieving
the session.

The payment intent id is the `providerRef` (the session id when there is no intent). Under Adaptive
Pricing the lookup reports the amount in the session's source currency, so the payment matches
billing's quote. `paidAt` is when the intent's charge was made, so a payment made on time is granted
however late it settles. A paid session that does not say what it charged, or whose intent comes
without its charge, is treated as invalid and looked up later. Disputes are decided by the dispute's
current state read from Stripe, so out-of-order events apply correctly.

## Tax

With `automaticTax`, Stripe Tax adds tax on top of prices at Checkout; billing's quote, grant check
and refunds work on the pre-tax subtotal.

[[src/stripe/tax.ts]] converts between the quoted amount and what was charged
([[src/stripe/tax.ts#chargedFor]], [[src/stripe/tax.ts#quotedFor]]), so a partial refund is sent in
the charged currency and amount.

## Shared webhook

Both providers share `<base>/providers/stripe/webhook`: the gateway verifies and classifies each
event, and hands only the ones it calls unrelated to the subscription provider.

Pack payments, refunds, disputes and fraud warnings stay with the gateway; those on charges billing
did not sell, such as subscription invoices, are logged. Unrelated events (subscriptions, schedules,
invoices) go to the subscription provider.

[[src/stripe/payments.ts#verifiedEvent]] verifies signatures. Checkout sessions without billing's
metadata are ignored. The subscription side
([[src/stripe/subscription-notices.ts#subscriptionNotices]]) verifies again and records
subscriptions, schedules and paid invoices ([[src/stripe/invoices.ts#recordPaidInvoice]]).

## Subscription provider

[[src/stripe/subscriptions.ts#stripeSubscriptions]] implements checkout, the customer portal and
meter-based overage; [[src/stripe/index.ts#stripeBilling]] adds plan changes
([[src/stripe/plan-changes.ts#stripePlanChanges]]), notices (subscriptions and paid invoices) and
account renames.

Customers are created on first checkout and stored in `billing-customers`
([[src/stripe/customers.ts#customerResolver]]); subscriptions are matched to accounts through them.

## Catalog sync

[[src/stripe/catalog.ts#syncStripeCatalog]] creates or updates the Stripe products, prices, meters
and portal configuration the catalog needs, and never deletes or archives anything.

It computes a desired state ([[src/stripe/catalog.ts#desiredStripeCatalog]]) and a plan of changes
([[src/stripe/catalog.ts#planStripeChanges]]) keyed by catalog-id lookup keys; updates set tax
behavior on existing prices and move lookup keys to new prices. The portal configuration
([[src/stripe/portal.ts#syncPortalConfiguration]]) turns plan switching off so plan changes go
through billing's quotes ([[subscriptions#Plan-change quotes]]). The configuration is found by
listing active ones and matching the `billing_catalog` tag client-side; a teammate's learning in
`.trail/learnings/` says Stripe cannot filter configurations by metadata server-side.

## Webhook endpoint checks

[[src/stripe/webhooks.ts#checkStripeWebhook]] reports and repairs the events an endpoint subscribes
to against [[src/stripe/webhooks.ts#STRIPE_WEBHOOK_EVENTS]], but never creates or deletes an
endpoint.

Stripe shows a new endpoint's signing secret only once, and storing it belongs to the host, not a
sync script. Repairs only add events, keeping the sync's never-delete rule. This decision is
recorded in `.trail/learnings/`.
