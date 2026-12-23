# Scheduling reconcile

Providers usually deliver each notice at least once, but one can still be lost: your app was down
past the provider's retry window, a webhook endpoint was misconfigured, or a firewall dropped it.
**Reconcile** settles those payments by asking each gateway what happened.

Enable it with a secret:

```ts
billingPlugin({
	// ...
	reconcile: { secret: process.env.CRON_SECRET!, batch: 25 },
})
```

This mounts `GET` and `POST <base>/payments/reconcile` (`/api/billing/payments/reconcile` by
default). A call must send `Authorization: Bearer <secret>`; anything else answers
`401 UNAUTHENTICATED`. Use a long random secret (for example `openssl rand -hex 32`), keep it in
your environment, and never send it to a browser.

## What one run does

1. Select up to `batch` (default 25) pending payments that have a `checkoutRef` and were created
   more than two minutes ago, from gateways still configured, least recently checked first
   (never-checked first).
2. For each, call the gateway's `lookup`, stamp `lastCheckedAt`, and:
   - **paid**: confirm, granting the pack's credits once;
   - **failed**: fail;
   - **still open** an hour after its quote expired: fail;
   - otherwise: leave it.
3. Answer `{ checked, confirmed, failed, unchanged, errors }`. A payment whose lookup failed counts
   under `errors` and is logged; the next run tries it again.

Payments are settled one at a time, and each settles on its own, so one failure does not stop the
rest. A run is safe to repeat or overlap: confirmation is idempotent per payment.

A payment made on time is still credited after a long outage if the gateway reports when it was paid,
as Stripe's does. If the gateway doesn't, a payment confirmed more than an hour after its quote
expired is failed and logged for you to refund.

**How often:** every 5 to 15 minutes suits most apps. Raise `batch` if pending payments pile up
faster than one batch per run.

## Vercel Cron

Vercel Cron calls a path with `GET` and sends `Authorization: Bearer $CRON_SECRET` when the project
has a `CRON_SECRET` environment variable.

```json
{
	"crons": [{ "path": "/api/billing/payments/reconcile", "schedule": "*/15 * * * *" }]
}
```

Set `CRON_SECRET` in the project's environment variables and pass it as `reconcile.secret`.

## GitHub Actions

```yaml
name: Reconcile payments
on:
  schedule:
    - cron: '*/15 * * * *'
  workflow_dispatch:

jobs:
  reconcile:
    runs-on: ubuntu-latest
    steps:
      - name: Reconcile
        run: |
          curl --fail-with-body --silent --show-error \
            -H "Authorization: Bearer ${{ secrets.RECONCILE_SECRET }}" \
            https://app.example.com/api/billing/payments/reconcile
```

GitHub may delay scheduled workflows under load, so prefer a platform scheduler when you have one.

## System cron or Kubernetes

```cron
*/15 * * * * curl -fsS -H "Authorization: Bearer $RECONCILE_SECRET" https://app.example.com/api/billing/payments/reconcile > /dev/null
```

A Kubernetes `CronJob` running the same `curl` works the same way.

## Payload jobs

To run it inside Payload's job queue instead of over HTTP, schedule a task that calls the route on
your own deployment with the secret. The route is the supported entry point.

## Credit expiry

Expired credit lots are written off when an account's balance is next read, so no job is needed
for expiry. If you want expiries recorded promptly for reporting, read each account's balance on a
schedule with `createAccountAccess(catalog).balance(payload, accountId)`.
