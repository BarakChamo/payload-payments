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

`stripeBilling(catalog, settings, client?)` returns:

| Property        | Description                                                                 |
| --------------- | --------------------------------------------------------------------------- |
| `payments`      | A `PaymentGateway` named `stripe`, for credit packs.                        |
| `subscriptions` | A `SubscriptionProvider` named `stripe`, for plans, plan changes and usage. |
| `client`        | The `Stripe` client both use.                                               |

Building them makes no request. The default client uses the web-platform `fetch`, looked up at each
call. Pass your own `Stripe` client as the third argument to configure it differently. You may use
either provider alone.

## Setup

1. **Sync the catalog.** Subscriptions and overage need Stripe products, prices and meters. Run
   `syncStripeCatalog` from an operator script, after each catalog change:

   ```ts
   import Stripe from 'stripe'
   import { syncStripeCatalog } from 'payload-payments/stripe'

   const plan = await syncStripeCatalog(new Stripe(process.env.STRIPE_SECRET_KEY!), catalog)
   console.log(plan) // { meters, products, prices } it created
   ```

   It creates:
   - one product per paid plan, `<catalog.id>_plan_<plan>`;
   - a recurring price per interval, looked up by `<catalog.id>_plan_<plan>_month` or `_year`;
   - for each meter with `overage`, a Stripe meter (`<catalog.id>_<meter>`) and a metered price
     (`<catalog.id>_overage_<meter>`).

   It never deletes or archives anything. A changed amount becomes a new price that takes over the
   lookup key, so existing subscriptions keep their price. Running it twice writes nothing the
   second time. `desiredStripeCatalog` and `planStripeChanges` are its pure parts, for a dry run.

   Credit packs need nothing in Stripe: their checkout charges the quote inline.

2. **Register the webhook.** In the Stripe Dashboard (or with the Stripe CLI), send events to:

   ```text
   https://<your-host>/api/billing/providers/stripe/webhook
   ```

   (`/api` is Payload's API route and `/billing` the plugin's `basePath`.) Subscribe to:

   - `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
     `checkout.session.async_payment_failed`, `checkout.session.expired`;
   - `refund.created`, `refund.updated`;
   - `charge.dispute.created`, `charge.dispute.closed`;
   - `customer.subscription.created`, `customer.subscription.updated`,
     `customer.subscription.deleted`;
   - `subscription_schedule.updated`, `subscription_schedule.released`,
     `subscription_schedule.canceled`;
   - `invoice.paid`;
   - optionally `radar.early_fraud_warning.created`, which billing logs as a warning naming the
     charge, for an operator to review and refund before it becomes a dispute.

   Disputes and refunds of subscription invoices reverse no credits (billing did not sell that
   charge) and are logged; respond to disputes in the Stripe Dashboard.

   Set the signing secret as `webhookSecret`. Billing reads every subscription, invoice and payment
   again from Stripe before acting on it, so the endpoint's API version does not change what is
   recorded. Billing's own client uses the Stripe SDK's API version; a client you pass in must use
   `2025-03-31.basil` or later, whose subscription and invoice fields billing reads.

3. **Configure the customer portal** in the Stripe Dashboard if you use `openPortal`.

4. **Schedule reconcile** (see [Scheduling reconcile](scheduling.md)) so a pack paid while
   webhooks were failing is still credited.

For local development, `stripe listen --forward-to <your-local-url>/api/billing/providers/stripe/webhook`
prints a webhook secret to use.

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

| Behavior     | Detail                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Currencies   | Any (`currencies: []`).                                                                                                       |
| Expiry       | Checkout sessions close 31 to 1439 minutes after creation; the quote's expiry is fitted into that range.                    |
| Checkout     | A hosted Checkout session in `payment` mode with one inline line item (the quote), `metadata.billingPayment` and `metadata.billingAccount`. |
| Customers    | The account's Stripe customer, created on its first checkout and kept in `billing-customers`; subscriptions are matched to accounts through it.    |
| Lookup       | Retrieves the session with its payment intent: `expired`, or `complete` with a cancelled or failed payment intent, is `failed`; not yet `complete` is `open`; `complete` and `unpaid` is `pending`; paid is `paid`. |
| `providerRef`| The payment intent id.                                                                                                         |
| Refunds      | `refunds.create` on the payment intent, with billing's idempotency key. Credits are reversed when a refund event reports the refund succeeded. |
| Disputes     | Each `charge.dispute.*` event is decided by the dispute's current state, read from Stripe, so events arriving out of order apply correctly. An open dispute or inquiry freezes the payment's credits; a won dispute, a closed inquiry (`warning_closed`) or a `prevented` dispute releases them; a lost one charges back. |

### Adaptive Pricing

With [Adaptive Pricing](https://docs.stripe.com/payments/checkout/adaptive-pricing), Stripe may
show the buyer a local currency. The lookup reports the amount in the currency the session was
created in, from `currency_conversion.source_currency` and `amount_total`, so the payment matches
billing's quote. A paid session that does not say what it charged is treated as an invalid answer
and looked up again later.

## The subscription provider

| Feature         | Implementation                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| Checkout        | A Checkout session in `subscription` mode with the plan's price and every overage price, trial days when due. |
| Portal          | A Stripe billing portal session for the account's customer.                                                    |
| Plan changes    | Prices an immediate change from Stripe's prorated invoice preview, then updates the subscription; schedules a renewal change through a subscription schedule; cancels at period end. Undo releases the schedule or the cancellation. Every write is idempotent per quote. |
| Paid periods    | Each catalog plan line of a paid invoice (`invoice.paid`) is recorded as a paid period, once per line.        |
| Overage         | `reportUsage` sends a meter event (`<catalog.id>_<meter>`) with the ledger key as Stripe's idempotency identifier. |
| Account renames | Updates the Stripe customer's name when the host calls `accountRenamed`.                                     |

Prices are found by lookup key when needed. A missing price throws, naming the lookup key: run
`syncStripeCatalog`.

## Tests

The repository tests the adapter three ways (see [TESTING.md](../TESTING.md)):

- against a fake Stripe transport, including the gateway contract suite;
- against `@emulators/stripe`, a local Stripe API emulator;
- against a real Stripe test-mode account, in the live suite, which runs only with a `sk_test_`
  key.
