# payload-payments

Credits, subscriptions and payments for [Payload](https://payloadcms.com). A sequenced credit
ledger with expiring credit lots, metered usage, credit packs and offers, subscription plans with
plan changes and overage, and a provider-neutral payment gateway contract, with Stripe built in.

- **Credits and meters.** Declare meters (a unit and a credit cost), plans (per-period grants,
  limits, features) and credit types (priority and expiry) in one typed catalog. Debits are
  idempotent per key, can reserve credits until work completes, and are spent in a fixed order.
- **A ledger you can audit.** Every balance change is an append-only row with the account's next
  sequence number. Balances are a cache folded from the ledger, rebuilt when missing or stale.
- **Credit packs and offers.** Packs owned by code or managed by admins, priced in several
  currencies (explicit price points or converted at checkout), and time-limited plan access bought
  with credits.
- **Subscriptions.** Hosted checkout, a billing portal, signed plan-change quotes (upgrade,
  downgrade, cancel, undo), trials, paid periods and billed overage, behind a
  `SubscriptionProvider` interface.
- **Payment gateways.** A small `PaymentGateway` contract with no Payload code in it. The plugin
  runs the whole flow for every gateway: checkout, signed notices, decisions by lookup, refunds,
  disputes and a reconcile run for notices that never came. A contract test suite and a
  deterministic test gateway come with it.
- **Stripe.** A payment gateway (Checkout, Adaptive Pricing, refunds, disputes) and a subscription
  provider (subscriptions, the customer portal, plan changes, invoices, meter-based overage), plus
  a catalog sync that creates Stripe products, prices and meters. Optional Stripe Tax adds tax on
  top of your prices at checkout.
- **Bring your own accounts and roles.** The plugin reads accounts and permissions through two
  small interfaces the host implements. It imports no auth library.

## Install

```bash
npm install payload-payments
```

Payload 3.94 or later, or Payload 4. Optional peers, needed only for the entry points that use
them:

| Peer      | Needed for                                            |
| --------- | ----------------------------------------------------- |
| `payload` | `./plugin`, `./plugin/testing`, `./stripe`            |
| `stripe`  | `./stripe` (v23)                                      |
| `react`   | `./react` (v19)                                       |
| `vitest`  | `./gateway/testing` (the gateway contract test suite) |

Node.js 22.23+, 24.22+ or 26.13+. The package is ESM only.

## Quick start

### 1. Declare a catalog

```ts
// billing.ts
import { defineBilling } from 'payload-payments'

export const catalog = defineBilling({
	id: 'acme', // prefixes every Stripe name, so several apps can share one Stripe account
	currency: 'usd',
	accounts: ['personal', 'team'],
	meters: {
		export: { label: 'Exports', unit: 'file', credits: 2 },
	},
	plans: {
		free: { label: 'Free', grants: { credits: 20 }, limits: { projects: 3 } },
		pro: {
			label: 'Pro',
			price: { monthly: 1500, annual: 15000 },
			grants: { credits: 500, export: 50 },
			limits: { projects: 50 },
			trialDays: 14,
		},
	},
	creditPacks: {
		starter: { label: '100 credits', credits: 100, price: 500 },
	},
})
```

### 2. Install the plugin

```ts
// payload.config.ts
import { buildConfig } from 'payload'
import { billingPlugin, roleAccess } from 'payload-payments/plugin'
import { stripeBilling } from 'payload-payments/stripe'

import { catalog } from './billing'
import { accounts } from './billing-accounts' // your BillingAccounts implementation

const stripe = stripeBilling(catalog, {
	secretKey: process.env.STRIPE_SECRET_KEY!,
	webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
})

export default buildConfig({
	// ...your collections, db, secret
	plugins: [
		billingPlugin({
			catalog,
			accounts,
			access: roleAccess({
				staff: ({ user }) => user?.role === 'admin' || user?.role === 'support',
				admin: ({ user }) => user?.role === 'admin',
				service: ({ user }) => user?.role === 'service',
			}),
			hosts: ['app.example.com'], // origins a checkout may return to
			payments: [stripe.payments],
			subscriptions: stripe.subscriptions,
			reconcile: { secret: process.env.CRON_SECRET! },
		}),
	],
})
```

Point Stripe's webhook at `https://<your-host>/api/billing/providers/stripe/webhook`, run your
database migrations, and schedule `GET /api/billing/payments/reconcile` (see
[Scheduling reconcile](docs/scheduling.md)).

### 3. Charge for work

On the server, with the plugin's Local API:

```ts
import { createAccountAccess } from 'payload-payments/plugin'

const billing = createAccountAccess(catalog)

const spent = await billing.spend(payload, {
	account: accountId,
	key: `export:${exportId}`, // idempotency key: a retry replays the first result
	credits: 2,
	label: 'Export',
})
if (!spent.ok) {
	// spent.error.code: 'INSUFFICIENT_CREDITS' | 'NO_BILLING_ACCOUNT' | ...
}
```

Or over HTTP, from a service that holds the service account's credentials:

```ts
import { createBillingClient } from 'payload-payments/client'

const service = createBillingClient(catalog, serviceFetch, { base: 'https://cms.example.com/api/billing' })
const charged = await service.debit({ userId, key: `export:${exportId}`, meter: 'export', quantity: 1 })
```

### 4. Show billing in the browser

```tsx
import { createBillingClient } from 'payload-payments/client'
import { createBillingHooks } from 'payload-payments/react'

const client = createBillingClient(catalog)
export const { BillingProvider, useBillingAccount, useBillingAction } = createBillingHooks(
	client.getAccounts,
	['export'] as const,
)
```

## Concepts

| Term                     | Meaning                                                                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| **Catalog**              | The typed definition of meters, plans, features, credit types, packs and offers (`defineBilling`).         |
| **Account**              | Who holds a balance: `personal` (one per user) or `team`. Accounts live in your collections.               |
| **Ledger**               | Append-only rows per account, each with the account's next sequence number.                                |
| **Lot**                  | Credits issued together, of one credit type, with an optional expiry. Spending draws from lots.            |
| **Reservation**          | A debit held until the work it paid for is captured or released (returned after ten minutes).             |
| **Credit pack**          | Credits sold for money, owned by code (`creditPacks`) or managed by admins.                                |
| **Offer**                | Access to a plan for a number of days, bought with credits.                                                |
| **Payment gateway**      | A provider that takes money for packs, implementing `PaymentGateway` with no Payload code.                 |
| **Subscription provider** | A provider that bills plans, implementing `SubscriptionProvider`.                                         |
| **Notice**               | A signed message a provider posts to `<basePath>/providers/<name>/webhook`.                                |
| **Lookup**               | Billing asking a gateway what happened to a payment. Payments are decided by lookups, never by notices.   |
| **Reconcile**            | A scheduled run that looks up pending payments whose notice never came.                                    |

Read [Concepts](docs/concepts.md) for the spending order, reversals, currencies and references.

## Entry points

| Import                              | Contents                                                                                           | Needs Payload |
| ----------------------------------- | -------------------------------------------------------------------------------------------------- | ------------- |
| `payload-payments`                  | The billing model: `defineBilling`, allocation, the ledger fold, lots, pack parsing, money quotes | No            |
| `payload-payments/changes`          | Wire schemas for plan-change previews and confirmations                                            | No            |
| `payload-payments/http`             | Wire schemas for every billing route, typed by your catalog (`billingSchemas`)                     | No            |
| `payload-payments/client`           | `createBillingClient` and storefront helpers (`formatMoney`, `packPrice`, ...)                    | No            |
| `payload-payments/react`            | `createBillingHooks`: a provider and hooks over one billing snapshot                              | No            |
| `payload-payments/gateway`          | The `PaymentGateway` contract and helpers for writing a gateway                                    | No            |
| `payload-payments/gateway/testing`  | `describeGatewayContract` and `testGateway`                                                        | No            |
| `payload-payments/plugin`           | `billingPlugin`, the account and access interfaces, `createAccountAccess`, provider APIs          | Yes           |
| `payload-payments/plugin/testing`   | A minimal test host and a deterministic subscription provider                                      | Yes           |
| `payload-payments/stripe`           | `stripeBilling` and the Stripe catalog sync                                                        | Yes           |

The full list of exports is in [API reference](docs/api.md).

## What the plugin adds

- **Collections**, in the admin group `Billing`: `billing-ledger`, `billing-balances`,
  `billing-payments`, `billing-credit-packs`, `billing-paid-periods`, `billing-access-grants`,
  `billing-customers` and `billing-subscriptions`. Each can be renamed and overridden.
- **Endpoints** under `<api>/billing` (the base path is configurable): the catalog and account
  snapshot, debits and reservations, pack checkout, offers, manual payments and refunds,
  subscription checkout and portal, plan changes, a notice route per provider, and reconcile. See
  [HTTP API](docs/http-api.md).
- **A boot step** that seeds admin-managed starter packs, after your own `onInit`.

It keeps your collections, endpoints, `onInit` and `custom` settings.

## Configuration highlights

```ts
billingPlugin({
	catalog,
	accounts, // BillingAccounts
	access, // BillingAccess, or roleAccess({ staff, admin, service })
	hosts: ['app.example.com', '*.preview.example.com'],
	payments: [stripe.payments, myGateway], // credit-pack gateways, in order of preference
	subscriptions: stripe.subscriptions, // optional; without it every account is on the free plan
	reconcile: { secret, batch: 25 }, // optional; mounts the reconcile route
	rates: fixedRates('ops', { eur: 0.92 }), // optional; converts pack prices into other currencies
	seedPacks: [{ key: 'boost', label: '250 credits', credits: 250, price: 1000 }],
	collections: { ledger: { slug: 'wallet-ledger' }, payments: { overrides: (c) => c } },
	endpoints: { basePath: '/billing' },
	admin: { group: 'Billing' },
	disabled: false,
})
```

Every option is described in [Configuration](docs/configuration.md).

## Documentation

- [Configuration](docs/configuration.md): every plugin option, collections, accounts and access
- [Concepts](docs/concepts.md): the ledger, lots, reservations, reversals, currencies, references
- [HTTP API](docs/http-api.md): every route, with authentication, requests and responses
- [Client and React](docs/client.md): `createBillingClient` and `createBillingHooks`
- [Payment gateways](docs/gateways.md): writing and testing a gateway
- [Stripe](docs/stripe.md): setup, webhooks, Adaptive Pricing, subscriptions, catalog sync
- [Subscriptions](docs/subscriptions.md): the provider contract, plan changes, usage
- [Scheduling reconcile](docs/scheduling.md): cron setups
- [Testing your integration](docs/testing-your-integration.md): the test host and test gateway
- [API reference](docs/api.md): every export by entry point

## Examples

Self-contained examples, each with a README and tests that run in this repository's suite:

- [Credits and meters](examples/credits-and-meters): a catalog, metered debits, reservations and
  credit grants.
- [Custom gateway](examples/custom-gateway): a payment gateway for a fictional provider, Acme Pay,
  passing the contract suite.
- [Stripe subscriptions](examples/stripe-subscriptions): Stripe as gateway and subscription
  provider.
- [Accounts and access](examples/accounts-and-access): implementing `BillingAccounts` and
  `BillingAccess` over your own collections.

## Local development

```bash
bun install
npm run dev        # a Payload admin with the plugin and a test gateway
npm test           # unit and integration tests (SQLite)
npm run test:e2e   # Playwright against the dev app
```

See [TESTING.md](TESTING.md) for the database matrix, Payload 3, the Stripe emulator and the live
Stripe suite, and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Compatibility

| Payload                | Databases                                        |
| ---------------------- | ------------------------------------------------ |
| 3.94+ and 4 (beta)     | Postgres, SQLite, MongoDB                        |

Offers and concurrent spends are atomic on databases with transactions (Postgres, a MongoDB
replica set). On SQLite, a failed step is completed by replaying the same key. CI runs every suite
on Payload 3 and 4 against all three databases.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
