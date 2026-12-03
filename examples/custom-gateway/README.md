# A custom payment gateway

How to sell credit packs through a payment provider billing doesn't ship. The example adapter is
for "Acme Pay", a fictional REST provider shaped like many regional ones:

- it answers HTTP 200 with a result code inside the body;
- it signs notices with HMAC-SHA512;
- it names currencies in upper case.

A gateway is a plain object with no Payload code: start a checkout, look a payment up, and read a
notice. The billing plugin is the one adapter that turns any gateway into these:

- the checkout route;
- a signed notice route at `/api/billing/providers/<name>/webhook`;
- payment decisions made from the lookup, never from the notice alone;
- refunds, and reconcile runs for notices that never came.

## What it shows

- `defineGateway`, which checks every request before your code runs:
  - currencies and minimums;
  - clamping or dropping the expiry;
  - an `https` redirect;
  - a lookup answer about another payment.
- `gatewayFetch` with a schema per answer, and `resultCodeReader` for result codes inside HTTP 200.
  Outages become `PROVIDER_UNAVAILABLE`, and billing asks the provider to redeliver.
- `hmac` and `constantTimeEqual` for signature checks.
- `describeGatewayContract`, the suite every adapter passes, run over a fake Acme API.
- The gateway installed in `billingPlugin`:
  - a signed notice grants the pack once the lookup finds it paid;
  - a forged notice is refused;
  - a lost notice is settled by the next reconcile run.

## Files

| File                            | What to read it for                                                |
| ------------------------------- | ------------------------------------------------------------------ |
| `src/acme-pay.ts`               | The adapter, as a provider package would publish it                |
| `src/config.ts`                 | Acme installed in billing, with reconcile                          |
| `fake-acme.ts`                  | Acme's API in memory, and signed notices, for the tests            |
| `acme-pay.unit.test.ts`         | The gateway contract suite over the fake API, no Payload           |
| `acme-pay.integration.test.ts`  | Checkout, notices and reconcile through the plugin's routes        |

`src/config.ts` builds on the plugin's test host (`payload-payments/plugin/testing`), which stands
in for your app's users and accounts. In your app, the wiring is two options:

```ts
billingPlugin({
	// ...catalog, accounts, access, hosts
	payments: [acmePay({ secretKey: process.env.ACME_SECRET_KEY })],
	reconcile: { secret: process.env.CRON_SECRET }, // a scheduler calls /api/billing/payments/reconcile
})
```

## Run it

```sh
npx vitest run --project unit examples/custom-gateway
npx vitest run --project int examples/custom-gateway
```

## Writing your own

1. Copy `src/acme-pay.ts` and replace the schemas and paths with your provider's.
2. Record a few real answers from the provider's sandbox and serve them from a fake like
   `fake-acme.ts`.
3. Run `describeGatewayContract` over it until it passes.
4. Install it in `payments`, and register `/api/billing/providers/<provider>/webhook` with the
   provider.
