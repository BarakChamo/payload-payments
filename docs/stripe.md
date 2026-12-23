# Stripe

`payload-payments/stripe` is Stripe's adapter: a payment gateway for credit packs and a
subscription provider for plans, built only on the plugin's public APIs. It needs the `stripe`
package (v23) and Payload.

```ts
import { billingPlugin } from 'payload-payments/plugin'
import { stripeBilling } from 'payload-payments/stripe'

const stripe = stripeBilling(catalog, {
	secretKey: process.env.STRIPE_SECRET_KEY!,
	webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
})

billingPlugin({
	// ...
	payments: [stripe.payments],
	subscriptions: stripe.subscriptions,
})
```

`settings`:

| Setting               | Description                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `secretKey`           | Your Stripe secret key.                                                                                                    |
| `webhookSecret`       | The signing secret of the webhook endpoint (see [Setup](#setup)).                                                          |
| `automaticTax`        | Has Stripe Tax add tax on top of every price at Checkout, for packs and subscriptions. Default `false`. See [Tax](#tax).   |
| `timeoutMs`           | Milliseconds before a Stripe request times out. Default `20000`. See [Timeouts and retries](#timeouts-and-retries).        |
| `maxNetworkRetries`   | Retries of a request that failed on the network or with a 409 or 5xx. Default `1`.                                         |
| `portalConfiguration` | The portal configuration `openPortal` uses. Default: the one the catalog sync created. See [the portal](#customer-portal). |

`stripeBilling(catalog, settings, client?)` returns:

| Property        | Description                                                                 |
| --------------- | --------------------------------------------------------------------------- |
| `payments`      | A `PaymentGateway` named `stripe`, for credit packs.                        |
| `subscriptions` | A `SubscriptionProvider` named `stripe`, for plans, plan changes and usage. |
| `client`        | The `Stripe` client both use.                                               |

Building them makes no request. The default client uses the web-platform `fetch`, looked up at each
call. Pass your own `Stripe` client as the third argument to configure it differently (its own
timeout and retry settings then apply). You may use either provider alone.

## Timeouts and retries

`stripeClient({ secretKey, timeoutMs?, maxNetworkRetries? })` builds the client billing uses by
default, and is exported for scripts. Requests time out after 20 seconds and retry once: billing's
writes carry idempotency keys, so a retry is safe. `StripeSettings.timeoutMs` and
`maxNetworkRetries` set the same options for the client billing builds.

## Setup

1. **Sync the catalog.** Subscriptions and overage need Stripe products, prices and meters. Run
   `syncStripeCatalog` from an operator script, after each catalog change:

   ```ts
   import { stripeClient, syncStripeCatalog } from 'payload-payments/stripe'

   const stripe = stripeClient({ secretKey: process.env.STRIPE_SECRET_KEY! })
   const plan = await syncStripeCatalog(stripe, catalog)
   console.log(plan) // { meters, products, prices, taxExclusive, portalConfiguration } it wrote
   ```

   It creates:
   - one product per paid plan, `<catalog.id>_plan_<plan>`;
   - a recurring price per interval, looked up by `<catalog.id>_plan_<plan>_month` or `_year`;
   - for each meter with `overage`, a Stripe meter (`<catalog.id>_<meter>`), and a product and
     metered price (both `<catalog.id>_overage_<meter>`).

   Every price is tax-exclusive: it is the price before tax, and Stripe Tax adds tax on top when
   `automaticTax` is on. A price synced before prices stated a tax behavior is marked exclusive in
   place (`taxExclusive` in the result). Stripe allows that once, from unspecified.

   It never deletes or archives anything. A changed amount, or a tax-inclusive price (whose tax
   behavior Stripe cannot change), becomes a new price that takes over the lookup key, so existing
   subscriptions keep their price. Running it twice writes nothing the second time.
   `desiredStripeCatalog` and `planStripeChanges` are its pure parts, for a dry run.

   It also keeps billing's [customer portal configuration](#customer-portal). Pass
   `syncStripeCatalog(stripe, catalog, { portal: false })` to leave the portal alone.

   Credit packs need nothing in Stripe: their checkout charges the quote inline.

2. **Register the webhook.** In the Stripe Dashboard (or with the Stripe CLI), send events to:

   ```text
   https://<your-host>/api/billing/providers/stripe/webhook
   ```

   (`/api` is Payload's API route and `/billing` the plugin's `basePath`.)
   `stripeWebhookUrl(origin, basePath = '/api/billing')` composes it; a host that mounts Payload's
   API elsewhere passes that, such as `stripeWebhookUrl(origin, '/admin/api/billing')`. The events
   are `STRIPE_WEBHOOK_EVENTS.required` (and `.optional`), exported for scripts. Subscribe to:

   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
     `checkout.session.async_payment_failed`, `checkout.session.expired`;
   - `refund.created`, `refund.updated`;
   - `charge.dispute.created`, `charge.dispute.closed`;
   - `customer.subscription.created`, `customer.subscription.updated`,
     `customer.subscription.deleted`;
   - `subscription_schedule.updated`, `subscription_schedule.released`,
     `subscription_schedule.canceled`;
   - `invoice.paid`;
   - `radar.early_fraud_warning.created`, required unless `fraudWarnings` is `log` (the default),
     where it is optional. Billing logs a warning naming the charge, for an operator to review and
     refund before it becomes a dispute. With `fraudWarnings: 'flag'` it also marks the credit-pack
     payment the warning names (`review: 'flagged'`); with `'hold'` it also freezes that payment's
     unspent credits until staff release it with `POST <base>/payments/:reference/release-review`
     or refund it. A warning on a charge billing did not sell, such as a subscription invoice, is
     only logged.

   `checkStripeWebhook(stripe, url, { fix?, optional? })` checks an existing endpoint against that
   list, from an operator script:

   ```ts
   const url = stripeWebhookUrl('https://app.example.com')
   const check = await checkStripeWebhook(stripe, url, { fix: true })
   // { found, endpoint, enabled, missing, missingOptional, added }
   ```

   It matches the endpoint by exact URL; an endpoint enabled for `*` misses nothing. Without `fix`
   it only reports. With `fix` it adds the missing required events (and the optional one with
   `optional: true`) to the endpoint, never removing any. It never creates or deletes an endpoint:
   a new endpoint's signing secret is shown only once, so create it in the Dashboard or with the
   CLI and store the secret as `webhookSecret`. The optional event is needed when the plugin's
   `fraudWarnings` option is not `'log'`.

   Disputes and refunds of subscription invoices reverse no credits (billing did not sell that
   charge) and are logged; respond to disputes in the Stripe Dashboard.

   Set the signing secret as `webhookSecret`. Billing reads every subscription, invoice and payment
   again from Stripe before acting on it, so the endpoint's API version does not change what is
   recorded. Billing's own client uses the Stripe SDK's API version; a client you pass in must use
   `2025-03-31.basil` or later, whose subscription and invoice fields billing reads.

3. **Customer portal.** The sync configures it (see [Customer portal](#customer-portal)); there is
   nothing to set up in the Dashboard.

4. **Set up Stripe Tax** if you turn on `automaticTax` (see [Tax](#tax)).

5. **Schedule reconcile** (see [Scheduling reconcile](scheduling.md)) so a pack paid while
   webhooks were failing is still credited.

For local development, `stripe listen --forward-to <your-local-url>/api/billing/providers/stripe/webhook`
prints a webhook secret to use.

## Customer portal

`syncStripeCatalog` creates billing's portal configuration, tagged with `metadata.billing_catalog`
set to the catalog id, or updates the one it finds by that tag. It leaves every other
configuration alone and deletes nothing. The configuration turns plan switching off (plan changes
go through billing's quote flow), and turns payment method updates and invoice history on.
Cancellation is on, at the end of the billing period with no proration, unless you pass
`{ portal: { cancellation: 'off' } }`. `{ portal: false }` skips the step; the result's
`portalConfiguration` is the id it wrote, or `null`.

`openPortal` opens the session with `StripeSettings.portalConfiguration` when set. Otherwise it
looks the configuration up by the same tag, once per `stripeBilling` instance (a failed lookup is
retried at the next portal). When there is none it logs a warning once and Stripe's default
configuration applies; a lookup failure never stops the portal opening.

## One webhook for both providers

Both providers share the notice route `<basePath>/providers/stripe/webhook`. The gateway verifies
each event (`stripe.webhooks.constructEventAsync`):

- Checkout sessions in `payment` mode carrying billing's reference (`metadata.billingPayment`) are
  payment hints, decided by retrieving the session;
- `refund.*` and `charge.dispute.*` events about a payment intent are refund and dispute hints;
- everything else is unrelated, and goes to the subscription provider, which verifies it again and
  records subscriptions, schedules and paid invoices.

A Checkout session billing did not start (no `billingPayment` metadata) is ignored.

## The payment gateway

| Behavior       | Detail                                                                                                                                                                                                                                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Currencies     | Any (`currencies: []`).                                                                                                                                                                                                                                                                                                                                        |
| Expiry         | Checkout sessions close 31 to 1439 minutes after creation; the quote's expiry is fitted into that range.                                                                                                                                                                                                                                                       |
| Checkout       | A hosted Checkout session in `payment` mode with one inline, tax-exclusive line item (the quote), `metadata.billingPayment` and `metadata.billingAccount`. With `automaticTax`, Stripe Tax adds tax on top.                                                                                                                                                    |
| Customers      | The account's Stripe customer, created on its first checkout and kept in `billing-customers`; subscriptions are matched to accounts through it.                                                                                                                                                                                                                |
| Lookup         | Retrieves the session with its payment intent and charge: `expired`, or `complete` with a cancelled or failed payment intent, is `failed`; not yet `complete` is `open`; `complete` and `unpaid` is `pending`; paid is `paid`, for the session's subtotal (the amount before tax), at the time its charge was made.                                            |
| `providerRef`  | The payment intent id, or the session id when there is no intent.                                                                                                                                                                                                                                                                                              |
| Refunds        | `refunds.create` on the payment intent, with billing's idempotency key and the amount billing asked for in `metadata.billingRefund`. A refund of everything left sends no amount, so Stripe refunds the rest of the charge; a partial one is converted to the charge (see [Tax](#tax)). Credits are reversed when a refund event reports the refund succeeded. |
| Fraud warnings | An early fraud warning naming a payment intent is applied to the pack payment with that `providerRef`, once per warning, as the `fraudWarnings` option says: logged, flagged for staff review, or held (credits frozen until staff release it).                                                                                                                |
| Disputes       | Each `charge.dispute.*` event is decided by the dispute's current state, read from Stripe, so events arriving out of order apply correctly. An open dispute or inquiry freezes the payment's credits; a won dispute, a closed inquiry (`warning_closed`) or a `prevented` dispute releases them; a lost one charges back.                                      |

### Adaptive Pricing

With [Adaptive Pricing](https://docs.stripe.com/payments/checkout/adaptive-pricing), Stripe may
show the buyer a local currency. The lookup reports the amount in the currency the session was
created in, from `currency_conversion.source_currency` and its `amount_subtotal`, so the payment
matches billing's quote. A paid session that does not say what it charged, or when, is treated as an
invalid answer and looked up again later. Refunds of a converted payment are sent in the currency charged,
converted the same way as tax.

## Tax

Your catalog's prices are prices before tax. With `automaticTax: true`,
[Stripe Tax](https://docs.stripe.com/tax/checkout) adds tax on top of them at Checkout, for packs
and subscriptions, so you keep the price you state and the buyer sees the tax before paying. Tax
stays inside the Stripe adapter: billing records, compares and refunds the price before tax, and
never sees the tax.

```ts
const stripe = stripeBilling(catalog, {
	secretKey: process.env.STRIPE_SECRET_KEY!,
	webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
	automaticTax: true,
})
```

**Before you turn it on**, set up Stripe Tax in the Dashboard: a head office address, a preset
product tax code, and a registration for each place you collect tax. Without a registration,
Checkout collects no tax there and raises no error, so open a test-mode Checkout and check that it
shows tax. Then run `syncStripeCatalog` so your plan prices are tax-exclusive.

What it does:

- Pack line items and synced prices are tax-exclusive (`tax_behavior: 'exclusive'`). Stripe's
  automatic default is exclusive only for USD and CAD, so billing states it.
- Both Checkout sessions set `automatic_tax: { enabled: true }` and
  `customer_update: { address: 'auto' }`. Checkout collects the buyer's address, and saving it to
  the customer is what lets Stripe tax renewal invoices.
- A pack is confirmed by the session's subtotal, the price billing quoted.
- Subscriptions bought through Checkout keep calculating tax on each invoice. Billing reads
  invoices only for their plan lines and periods, so tax on them changes nothing in billing.

Show prices as before tax in your storefront, for example "$10.00 plus tax at checkout".

### Refunds

Billing refunds in the amounts it quoted, before tax. The adapter converts each refund to the
charge by the Checkout session's ratio of charged to quoted, so the buyer gets back the refund's
share of the tax:

- **Full refunds** (everything not yet refunded) send no amount, and Stripe refunds the rest of the
  charge, tax included.
- **Partial refunds** are converted from the start of the payment, so a payment's partial refunds
  add up to its whole charge. A $10.00 pack charged at $10.80 refunds $5.40 for a $5.00 refund.
- **Refunds made in the Stripe Dashboard** are converted back: refunding $5.40 there reverses
  $5.00 of the pack's credits.

Stripe reduces the tax it reports for refunds of a Checkout payment. For a partial refund, Stripe
does not document how it splits the refund between price and tax, and its
[tax reports](https://docs.stripe.com/tax/reports) warn that partial refunds may not adjust taxable
amounts on their own. Check your tax reports after partial refunds of taxed payments, and adjust
them in Stripe where needed. Full refunds need no adjustment.

A dispute the buyer wins does not reduce the tax Stripe reported: you still owe tax on money you
lost. Respond to disputes, and act on early fraud warnings (see [Setup](#setup)), to keep these
rare.

## The subscription provider

| Feature         | Implementation                                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Checkout        | A Checkout session in `subscription` mode with the plan's price and every overage price, trial days when due. With `automaticTax`, Stripe Tax adds tax to the subscription's invoices.                                                                                    |
| Portal          | A Stripe billing portal session for the account's customer.                                                                                                                                                                                                               |
| Plan changes    | Prices an immediate change from Stripe's prorated invoice preview, then updates the subscription; schedules a renewal change through a subscription schedule; cancels at period end. Undo releases the schedule or the cancellation. Every write is idempotent per quote. |
| Paid periods    | Each catalog plan line of a paid invoice (`invoice.paid`) is recorded as a paid period, once per line.                                                                                                                                                                    |
| Overage         | `reportUsage` sends a meter event (`<catalog.id>_<meter>`) with the ledger key as Stripe's idempotency identifier.                                                                                                                                                        |
| Account renames | Updates the Stripe customer's name when the host calls `accountRenamed`.                                                                                                                                                                                                  |

Prices are found by lookup key when needed. A missing price throws, naming the lookup key: run
`syncStripeCatalog`.

## Tests

The repository tests the adapter three ways (see [TESTING.md](../TESTING.md)):

- against a fake Stripe transport, including the gateway contract suite;
- against `@emulators/stripe`, a local Stripe API emulator;
- against a real Stripe test-mode account, in the live suite, which runs only with a `sk_test_`
  key.
