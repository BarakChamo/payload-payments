# Stripe: card packs and subscriptions

Stripe as both of billing's providers. `stripeBilling()` returns a payment gateway that sells
credit packs by card and a subscription provider that bills plans, plan changes, the customer
portal and metered overage. Both share one signed webhook URL:
`/api/billing/providers/stripe/webhook`.

## What it shows

- A catalog with a free plan and a Pro plan billed monthly or yearly, renders that bill overage on
  Pro, and a credit pack.
- `syncStripeCatalog`, which creates the plans' products, prices and meter, and creates nothing on
  a second run. Packs need nothing in Stripe: their Checkout charges the quote inline.
- `stripeOptions()`, the two billing options Stripe fills (`payments` and `subscriptions`), on the
  test host and on a real host.
- Against an in-process Stripe emulator:
  - a pack Checkout charges its quote inline and closes no sooner than the quote;
  - the signed `checkout.session.completed` webhook, delivered twice, grants the pack once through
    billing's lookup;
  - an expired session fails the payment.
- Against a real Stripe sandbox, when you supply a test key:
  - subscription, pack and portal sessions;
  - a paid Pro subscription recorded from its webhooks, then cancelled and restored;
  - a refund reversed once;
  - a lost dispute charged back.

## Files

| File                                  | What to read it for                                            |
| ------------------------------------- | -------------------------------------------------------------- |
| `src/catalog.ts`                      | Plans with prices, overage, and a pack                         |
| `src/config.ts`                       | `stripeBilling` as billing's options                           |
| `src/sync.ts`                         | Creating the Stripe catalog, idempotently                      |
| `src/payload.config.ts`               | A deployment: a real host, Postgres, Stripe and reconcile      |
| `stripe-emulator.integration.test.ts` | Pack Checkout against the emulator                             |
| `stripe-sandbox.live.test.ts`         | Subscriptions, refunds and disputes in a Stripe sandbox        |

## Run it

```sh
# The emulator suite needs no account or key.
npx vitest run --project int examples/stripe-subscriptions

# The sandbox suite skips unless STRIPE_SECRET_KEY is a test-mode key (sk_test_...).
STRIPE_SECRET_KEY=sk_test_... npx vitest run --project live examples/stripe-subscriptions
```

The sandbox suite signs the events it delivers with a local secret, so it needs no webhook
endpoint, and it keeps billing's records in a throwaway database. It creates products, prices,
customers and test clocks in the sandbox, and deletes its test clocks when it finishes.

## Deploying

1. Run `sync.ts` against the account (sandbox first).
2. In Stripe, add a webhook endpoint at `https://<your host>/api/billing/providers/stripe/webhook`
   for `checkout.session.*`, `customer.subscription.*`, `subscription_schedule.*`, `invoice.paid`,
   `refund.*` and `charge.dispute.*`.
3. Set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `CRON_SECRET`, `DATABASE_URL`,
   `PAYLOAD_SECRET` and `APP_HOST`, and schedule a call to `/api/billing/payments/reconcile` with
   `Authorization: Bearer $CRON_SECRET`.
