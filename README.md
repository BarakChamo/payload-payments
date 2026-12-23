<div align="center">

# payload-payments

**Credits, subscriptions and payments for Payload CMS.**

A typed credit ledger, metered usage, credit packs and plans, with Stripe built in and a small
contract for any other payment provider.

[![npm](https://img.shields.io/npm/v/payload-payments)](https://www.npmjs.com/package/payload-payments)
[![CI](https://github.com/BarakChamo/payload-payments/actions/workflows/ci.yml/badge.svg)](https://github.com/BarakChamo/payload-payments/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Payload 3 and 4](https://img.shields.io/badge/payload-3.94%2B%20%7C%204-black)

[Quick start](#quick-start) · [Docs](docs/README.md) · [Examples](examples/README.md) ·
[API reference](docs/api.md) · [Changelog](CHANGELOG.md)

</div>

---

Your product charges credits for work, sells credit packs, and bills plans by subscription.
payload-payments does all three inside your Payload app, using your own users, accounts and roles.
Every balance change is a row in an append-only ledger you can audit. Payments are decided by asking
the provider what happened, never by trusting a webhook.

## Quick start

```bash
npm install payload-payments
```

You need Node.js 22.23+, 24.22+ or 26.13+, and Payload 3.94+ or Payload 4. The package is ESM
only. `stripe` (v23) and `react` (v19) are optional peers, needed only by the
[entry points](docs/entry-points.md) that use them.

### 1. Declare what you sell

One typed catalog holds your meters, plans and credit packs:

```ts
// billing.ts
import { defineBilling } from 'payload-payments'

export const catalog = defineBilling({
	id: 'acme', // prefixes Stripe names, so several apps can share one Stripe account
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

### 2. Add the plugin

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
	// ...your collections, db and secret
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

`accounts` tells billing where your accounts live and who belongs to them. The
[accounts and access example](examples/accounts-and-access) shows a full implementation.

### 3. Finish the setup

1. Run your database migrations.
2. Point Stripe's webhook at `https://<your-host>/api/billing/providers/stripe/webhook`.
3. Schedule `GET /api/billing/payments/reconcile` to catch payments whose webhook never arrived
   ([cron recipes](docs/scheduling.md)).

### 4. Charge for work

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

## Features

- **[Catalog](#the-catalog)**: meters, plans, credit types, packs and offers in one typed definition
- **[Credits and the ledger](#credits-and-the-ledger)**: idempotent debits, reservations, expiring
  lots and a fixed spending order
- **[Credit packs and offers](#credit-packs-and-offers)**: packs in any currency, owned by code or
  managed by admins, and plan access bought with credits
- **[Subscriptions](#subscriptions)**: checkout, a billing portal, signed plan changes, trials and
  billed overage
- **[Payment gateways](#payment-gateways)**: a provider-neutral contract with checkout, refunds,
  disputes and reconcile
- **[Stripe](#stripe)**: a gateway, a subscription provider and a catalog sync
- **[Your accounts, your roles](#accounts-and-access)**: two small interfaces, no auth library
- **[Client and React](#client-and-react)**: a typed HTTP client and hooks for the browser

## The catalog

`defineBilling` checks your catalog when it loads and types everything by its own keys. A misspelled
meter, plan or feature fails at compile time in the client, the hooks and the server API.

| Part             | What it declares                                                        |
| ---------------- | ----------------------------------------------------------------------- |
| **Meters**       | A metered action, its unit and its credit cost per unit                 |
| **Plans**        | Credits granted each period, limits, features, daily caps, price, trial |
| **Credit types** | Kinds of credits, each with a spending priority and an optional expiry  |
| **Credit packs** | Credits sold for money                                                  |
| **Offers**       | Access to a plan for a number of days, sold for credits                 |

→ [Concepts: the catalog](docs/concepts.md#the-catalog) ·
[Configuration](docs/configuration.md#the-catalog)

## Credits and the ledger

Every change to a balance is a ledger row. Each row is written once and takes the account's next
sequence number, so two concurrent spends can never draw the same credits. Balances are a cached
fold of the ledger, and are rebuilt whenever the cache is missing or stale.

A debit is paid in a fixed order:

1. the meter's own allowance for the period
2. the plan's period credits
3. credit lots, by priority, then soonest expiry, then oldest
4. billed overage, on a metered `POST /api/billing/debit` when the meter and subscription allow it

Every write takes an **idempotency key**, so a retry replays the first result. Long-running work can
**reserve** credits, then capture them if it succeeds or release them if it fails. A reservation
nobody ends returns its credits after ten minutes, unless you set another lifetime or policy.

→ [Concepts: the ledger, lots and reservations](docs/concepts.md#the-ledger)

## Credit packs and offers

**Credit packs** sell credits for money. Packs defined in your catalog change only in code. Admins
can create, reprice and archive their own packs in the `billing-credit-packs` collection. A pack can
have an explicit price in each currency, or be converted from its primary price through a rate
source at checkout.

**Offers** sell time-limited access to a plan for credits. Buying an offer again extends the access.
Product code can also issue **access grants** directly, for trials, promotions or support.

→ [Concepts: packs](docs/concepts.md#credit-packs) ·
[offers and grants](docs/concepts.md#offers-and-access-grants) ·
[currencies](docs/concepts.md#currencies)

## Subscriptions

Plans are billed by a `SubscriptionProvider`. With one configured, you get hosted checkout, a
billing portal, signed plan-change quotes (upgrade, downgrade, cancel, undo), trials, paid periods
and metered overage. Without one, every account is on the free plan.

→ [Subscriptions](docs/subscriptions.md)

## Payment gateways

A payment gateway takes money for credit packs. The `PaymentGateway` contract is small and contains
no Payload code. The plugin runs the rest of the flow for every gateway:

- **Checkout.** A pending payment is created with a quote, and the gateway opens a hosted checkout.
- **Decision.** A notice only triggers a lookup, and the lookup decides the payment, so a forged or
  replayed webhook can't grant credits.
- **Reconcile.** A scheduled run looks up payments whose notice never came.
- **Refunds and disputes.** Both reverse the credits the payment granted, according to your policy.
- **Fraud warnings.** With `fraudWarnings: 'flag'` or `'hold'`, a provider's early fraud warning
  marks the payment for staff review, and `hold` also freezes its credits until staff release or
  refund it.

The package includes a contract test suite and a deterministic test gateway, so you can write and
test a new provider without a sandbox account.

→ [Payment gateways](docs/gateways.md) · [Custom gateway example](examples/custom-gateway)

## Stripe

`stripeBilling(catalog, options)` returns both a payment gateway (Checkout, Adaptive Pricing,
refunds and disputes) and a subscription provider (subscriptions, the customer portal, plan changes,
invoices and meter-based overage). One webhook serves both. A catalog sync creates the matching
Stripe products, prices and meters, and the customer portal configuration (plan switching off, so
plan changes go through billing's quotes). `checkStripeWebhook` reports and repairs the events your
endpoint subscribes to. Optional Stripe Tax (`automaticTax: true`) adds tax on top of
your prices at checkout, for packs and subscriptions.

→ [Stripe](docs/stripe.md) · [Stripe subscriptions example](examples/stripe-subscriptions)

## Accounts and access

A balance belongs to an **account**, either `personal` (one per user) or `team`. Accounts and
memberships stay in your own collections. Billing reads them through two interfaces you implement:

- `BillingAccounts`: where accounts live and who belongs to them
- `BillingAccess`: who may act as staff, admin or service (`roleAccess` covers the common case)

→ [Configuration: accounts and access](docs/configuration.md#accounts) ·
[Accounts and access example](examples/accounts-and-access)

## Client and React

`createBillingClient` is a typed client for every billing route, for the browser or for a service
calling with its own credentials. `createBillingHooks` wraps it in a React provider and hooks:

```tsx
import { createBillingClient } from 'payload-payments/client'
import { createBillingHooks } from 'payload-payments/react'

const client = createBillingClient(catalog)

export const { BillingProvider, useBillingAccount, useBillingAction } = createBillingHooks(
	client.getAccounts,
	['export'] as const,
)
```

A server component that already read `getAccounts` through `forwardingFetch` passes it as
`<BillingProvider initial={snapshot}>`, so billing shows on the first render. `planOptions`,
`canUndoChange` and `pendingChange` read a pricing screen's choices from the snapshot, and both
clients time out after 15 seconds (`timeoutMs`).

→ [Client and React](docs/client.md) · [HTTP API](docs/http-api.md)

## What the plugin adds

| Adds            | Details                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Collections** | Ledger, balances, payments, credit packs, paid periods, access grants, customers, subscriptions                                                        |
| **Endpoints**   | Catalog, accounts and their history, debits, reservations, checkout, offers, refunds, reviews, plan changes, webhooks, reconcile, under `/api/billing` |
| **A boot step** | Seeds admin-managed starter packs after your own `onInit`                                                                                              |

Every collection can be renamed and overridden, and the base path and admin group are configurable.
Your own collections, endpoints, `onInit` and `custom` settings are kept.

→ [Configuration](docs/configuration.md)

## Compatibility

| Payload            | Databases                 | Node.js                  |
| ------------------ | ------------------------- | ------------------------ |
| 3.94+ and 4 (beta) | Postgres, SQLite, MongoDB | 22.23+, 24.22+ or 26.13+ |

Offers and concurrent spends are atomic on databases with transactions (Postgres, or a MongoDB
replica set). On SQLite, replaying the same key completes a step that failed partway. CI runs every
suite on Payload 3 and 4 against all three databases.

## Documentation

| Guide                                                        | Covers                                                           |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| [Concepts](docs/concepts.md)                                 | The ledger, lots, reservations, reversals, currencies            |
| [Configuration](docs/configuration.md)                       | Every plugin option, collections, accounts and access            |
| [Entry points](docs/entry-points.md)                         | What each subpackage is for and what it needs                    |
| [HTTP API](docs/http-api.md)                                 | Every route, with auth, requests and responses                   |
| [Client and React](docs/client.md)                           | `createBillingClient` and `createBillingHooks`                   |
| [Subscriptions](docs/subscriptions.md)                       | The provider contract, plan changes, overage                     |
| [Payment gateways](docs/gateways.md)                         | Writing and testing a gateway                                    |
| [Stripe](docs/stripe.md)                                     | Setup, webhooks, Adaptive Pricing, catalog sync, tax             |
| [Scheduling reconcile](docs/scheduling.md)                   | Cron setups for Vercel, GitHub Actions, Kubernetes, Payload jobs |
| [Testing your integration](docs/testing-your-integration.md) | The test host, test gateway and test subscription provider       |
| [API reference](docs/api.md)                                 | Every export, by entry point                                     |

Self-contained, tested examples are in [examples/](examples/README.md).

## Contributing

```bash
bun install
npm run dev        # a Payload admin with the plugin and a test gateway
npm test           # unit and integration tests (SQLite)
npm run test:e2e   # Playwright against the dev app
```

No Stripe account, Docker or database server needed. Read [CONTRIBUTING.md](CONTRIBUTING.md)
before opening a pull request, and [TESTING.md](TESTING.md) for the database matrix, Payload 3 and
the Stripe suites.

Report security issues privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
