# Client and React

`payload-payments/client` and `payload-payments/react` run in browsers and servers alike. Neither
imports Payload.

## `createBillingClient(catalog, fetch?, options?)`

```ts
import { createBillingClient } from 'payload-payments/client'

const client = createBillingClient(catalog) // same-origin, under /api/billing
```

| Argument  | Default                    | Description                                                                                                                                   |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog` | (required)                 | Your catalog, which types plan, meter, limit and feature keys and validates responses against them.                                           |
| `fetch`   | the global `fetch`         | The transport. Supply your own to add credentials, set a base URL, or route through a service binding.                                        |
| `options` | `{ base: '/api/billing' }` | `base` is the billing routes' path or URL: Payload's API route plus the plugin's `basePath`. `timeoutMs` is how long each call waits (15000). |

Requests are sent with `cache: 'no-store'` and `credentials: 'same-origin'`. Every method resolves
to a `Result` and never throws: `{ ok: true, value }`, or `{ ok: false, error: { code, message,
status? } }` with the route's error and HTTP status, `UNAVAILABLE` when billing could not be
reached or did not answer within `timeoutMs` (`Billing did not answer in time.`), or
`INVALID_RESPONSE` when the response does not match your catalog.

### Signed-in calls (browser)

| Method                                                                                                     | Route                                               |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `getCatalog()`                                                                                             | `GET catalog`                                       |
| `getAccounts()`                                                                                            | `GET accounts`                                      |
| `buyPack(accountId, pack, { currency?, provider? })`                                                       | `POST credit-packs/checkout` → `{ url }`            |
| `buyOffer(accountId, offer, key)`                                                                          | `POST offers/purchase`                              |
| `checkoutPlan(accountId, plan, annual, returnUrl?)`                                                        | `POST subscriptions/checkout` → `{ url }`           |
| `openPortal(accountId, returnUrl?)`                                                                        | `POST subscriptions/portal` → `{ url }`             |
| `previewChange(accountId, plan)`                                                                           | `POST plan-change` (preview)                        |
| `changePlan({ accountId, operation: 'confirm', token })` or `changePlan({ accountId, operation: 'undo' })` | `POST plan-change`                                  |
| `reservation(id)`                                                                                          | `GET reservations/:id` → status, expiry, `released` |
| `ledger(accountId, { cursor?, limit? })`                                                                   | `GET accounts/:id/ledger`                           |
| `payments(accountId, { cursor?, limit? })`                                                                 | `GET accounts/:id/payments`                         |
| `subscription(accountId)`                                                                                  | `GET accounts/:id/subscription`                     |

`ledger` and `payments` answer a page with `nextCursor`; pass it back as `cursor` for the next one.

Rendering on the server for a signed-in request, wrap fetch with `forwardingFetch(request.headers)`.
It carries the request's cookie, authorization and origin, and leaves redirects to the app. Give the
client an absolute `base`:

```ts
const client = createBillingClient(catalog, forwardingFetch(await headers()), {
	base: 'https://cms.example.com/api/billing',
})
```

A server component can read the snapshot this way and hand it to `BillingProvider` as `initial`, so
billing shows on the first render instead of after hydration and a round trip:

```tsx
// app/layout.tsx (a server component)
export default async function Layout({ children }: { children: ReactNode }) {
	const client = createBillingClient(catalog, forwardingFetch(await headers()), {
		base: 'https://cms.example.com/api/billing',
	})
	return <BillingProvider initial={await client.getAccounts()}>{children}</BillingProvider>
}
```

```ts
const bought = await client.buyPack(accountId, 'starter', { currency: 'eur' })
if (bought.ok) {
	window.location.assign(bought.value.url)
}
```

### Service calls (server)

`serviceBillingClient` is for a server holding the service account's key, such as an API that runs
the work billing charges for. It needs no catalog:

```ts
import { serviceBillingClient } from 'payload-payments/client'

const billing = serviceBillingClient({
	baseUrl: 'https://cms.example.com',
	apiKey: process.env.BILLING_SERVICE_KEY,
	header: 'x-api-key', // the default; the header your Payload auth reads the key from
	base: '/api/billing', // the default
	timeoutMs: 15_000, // the default; a call that takes longer fails as kind 'unavailable'
})

const reserved = await billing.reserve({
	userId,
	accountId,
	key: `render:${renderId}`,
	meter: 'render',
	quantity: 4,
	ttlMinutes: 20,
	onFailure: 'release',
})
if (!reserved.ok) {
	if (reserved.error.kind === 'payer') {
		// INSUFFICIENT_CREDITS, FEATURE_LOCKED, QUOTA_EXHAUSTED or KEY_CONFLICT: show it to the user
	} else {
		// billing is unavailable (error.code and error.status say why): retry or report
	}
	return
}

// ...the work finished with one render: keep one, refund the rest.
await billing.capture(reserved.value.reservation, { quantity: 1 })
// ...or it failed: apply the reservation's policy.
await billing.fail(reserved.value.reservation)
```

| Method                       | Route                             |
| ---------------------------- | --------------------------------- |
| `charge(request)`            | `POST debit`                      |
| `reserve(request)`           | `POST debit` with `reserve: true` |
| `capture(id, { quantity? })` | `POST reservations/:id/capture`   |
| `release(id)`                | `POST reservations/:id/release`   |
| `fail(id)`                   | `POST reservations/:id/fail`      |
| `extend(id, ttlMinutes)`     | `POST reservations/:id/extend`    |
| `reservation(id)`            | `GET reservations/:id`            |

Errors carry `kind`: `'payer'` for the codes in `PAYER_CODES`, the payer's own situation
(`INSUFFICIENT_CREDITS`, `FEATURE_LOCKED`, `QUOTA_EXHAUSTED`, `KEY_CONFLICT`, `NOT_A_MEMBER` and
`NO_BILLING_ACCOUNT`), and `'unavailable'` for everything else, `BILLING_BUSY`, an unknown meter and
an unreachable server included.

How the service authenticates is up to your Payload auth. Whatever passes your `access.usage` rule
works, such as a Payload API key on a `users` collection with `useAPIKey` enabled (send it as
`header: 'authorization'` with `apiKey: 'users API-Key <key>'`).

`createBillingClient` still has `debit`, `release`, `capture`, `fail` and `extend` for a transport
that carries the service's credentials.

To capture a reservation when the work's result is saved, call `captureReservation(req, operation,
key)` from `payload-payments/plugin` in the hook that saves it, with the same request, so the
capture commits with the result. `operation` is the debit's `key`, and `key` is the reservation id.

## Gating on the snapshot

`gate(snapshot, check, accountId?)` says whether the account snapshot allows an action, so a UI
can hide or disable it before calling the server. It checks the payer unless you pass an account.

```ts
gate(snapshot, { feature: 'css_export' }) // { allowed: true }
gate(snapshot, { plan: ['pro', 'team'] }) // { allowed: false, reason: 'PLAN_REQUIRED' }
gate(snapshot, { meter: 'render', quantity: 4 })
```

For one unit of a meter it takes the server's own answer. For more units it also checks today's
limit, the plan's allowance and the credits. Possible reasons: `FEATURE_LOCKED`, `PLAN_REQUIRED`,
`QUOTA_EXHAUSTED`, `INSUFFICIENT_CREDITS`, `UNKNOWN_METER` and `NO_ACCOUNT`. An active access grant
counts toward a plan gate. The server still decides; the gate is for display. To enforce the same
checks on the server, use the [gates](api.md#gates) in `payload-payments/plugin`.

## Plan choices

`planOptions(account, catalog)` lists the catalog's plans for the account's type, in catalog order,
each as `{ plan, state, choosable }`. `state` is `current`, `scheduled` (a switch is queued),
`invite` (by invitation only), `available`, or `blocked` (the server would refuse the move).
`choosable` is `available` and the viewer can manage the account. Blocked and available come from
the account's `eligiblePlans`, which the server computes; an older server sends none, and then every
plan that is not current, scheduled or invite-only is `available`.

```ts
import { canUndoChange, pendingChange, planOptions } from 'payload-payments/client'

for (const { plan, state, choosable } of planOptions(account, catalog)) {
	// render the plan; enable its button only when choosable
}
const pending = pendingChange(account) // { kind: 'switch', plan, at } | { kind: 'cancel', at } | null
const showUndo = canUndoChange(account) // a manager, with a scheduled change or a cancellation
```

`pendingChange` reports a scheduled plan change as `switch`, otherwise a `cancelsAt` date as
`cancel`; when both exist the switch wins. `canUndoChange` is true for a manager when either
exists. The inputs are the few fields each function reads, and optional fields accept `null`, so an
account parsed from GraphQL (nulls, only the selected fields) works as well as the REST snapshot.

## Storefront helpers

Pure functions over the account snapshot, also exported from `payload-payments/client`:

| Function                                                        | Returns                                                                                      |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `sellingCurrencies(snapshot)`                                   | The catalog currencies some gateway sells packs in, primary first.                           |
| `packPrice(snapshot, pack, currency)`                           | `{ kind: 'fixed', amount }`, `{ kind: 'converted' }` (priced at checkout), or `undefined`.   |
| `formatMoney(amount, currency, locale?)`                        | Minor units formatted by the currency's own digits: cents, or whole yen.                     |
| `packContents(grants, locale?)`                                 | What a pack issues, such as `1,500 Credits + 250 Bonus credits (expire after 90 days)`.      |
| `planPriceLabel(plan, { annual, currency, labels?, locale? })`  | `Pro · $9.00/month`, `Pro · monthly only` without an annual price, or `Pro` without a price. |
| `packLotsLabel(pack, { labels? })`                              | `' (100 credits + 50 bonus, 30-day)'`, or `''` for a single lot that never expires.          |
| `priceLabel(amount, currency, { interval?, labels?, locale? })` | `$9.00/month`.                                                                               |
| `creditsPerPeriodLabel(credits, { interval?, labels? })`        | `· 500 credits/month`.                                                                       |

The `labels` bag replaces the words (`month`, `year`, `monthlyOnly`, `day`, `credits`) for
translation. Calls to action such as `Review …` and `Invitation only` stay your app's strings.

```ts
const accounts = await client.getAccounts()
if (accounts.ok) {
	const snapshot = accounts.value
	for (const currency of sellingCurrencies(snapshot)) {
		for (const pack of snapshot.catalog.creditPacks) {
			const price = packPrice(snapshot, pack, currency)
			if (price?.kind === 'fixed') console.log(pack.label, formatMoney(price.amount, currency))
		}
	}
}
```

## React hooks

`createBillingHooks(load, meters)` from `payload-payments/react` binds a loader (usually
`client.getAccounts`) and your meter keys once, and returns a provider and hooks. React 19 is an
optional peer dependency.

```tsx
'use client'
import { createBillingClient } from 'payload-payments/client'
import { createBillingHooks } from 'payload-payments/react'

const client = createBillingClient(catalog)

export const {
	BillingProvider,
	useBillingAccount,
	useBillingAction,
	useBillingFeature,
	useBillingLimit,
} = createBillingHooks(client.getAccounts, ['export'] as const)
```

Mount one `BillingProvider` per signed-in session. It loads the snapshot, reloads it when the
window regains focus, and reloads it when the next date in it passes (a period end, a trial end, a
grant expiry, a daily limit reset). Given `initial`, a snapshot read on the server, it renders that
first and skips the load on mount; focus and dates still reload it.

| Hook                      | Returns                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `useBillingAccount()`     | `{ snapshot, refresh, billing, payer, credits }`. `snapshot` is `undefined` while loading, then a `Result`.                        |
| `useBillingAction(meter)` | `{ meter, access }`: the meter's catalog entry and the payer's `actions[meter]` (`code`, `message`, `dailyRemaining`, `resetsAt`). |
| `useBillingFeature(key)`  | Whether the payer has the feature. `false` until loaded.                                                                           |
| `useBillingLimit(key)`    | The payer's limit, or `undefined` until loaded.                                                                                    |

```tsx
function ExportButton() {
	const { access } = useBillingAction('export')
	const { refresh } = useBillingAccount()
	return (
		<button
			disabled={access?.code !== 'AVAILABLE'}
			title={access?.message}
			onClick={() => runExport().then(refresh)}
		>
			Export
		</button>
	)
}
```

Call `refresh()` after the user selects another account or after work settles. The hooks only
inform the UI: your server must still admit every operation, through the debit route or
`createAccountAccess`.

## Wire schemas

`payload-payments/http` exports the zod schemas behind every route (`accountsResponseSchema`,
`debitResponseSchema`, `checkoutRequestSchema`, `billingErrorResponseSchema` and others) and
`billingSchemas(catalog)`, which returns the `catalog` and `accounts` schemas typed by your
catalog's keys. `payload-payments/changes` exports `planChangeRequest`, `planQuote` and
`changeResult`.
