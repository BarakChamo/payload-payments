# Client and React

`payload-payments/client` and `payload-payments/react` run in browsers and servers alike. Neither
imports Payload.

## `createBillingClient(catalog, fetch?, options?)`

```ts
import { createBillingClient } from 'payload-payments/client'

const client = createBillingClient(catalog) // same-origin, under /api/billing
```

| Argument  | Default                     | Description                                                                                              |
| --------- | --------------------------- | -------------------------------------------------------------------------------------------------------- |
| `catalog` | (required)                  | Your catalog, which types plan, meter, limit and feature keys and validates responses against them.     |
| `fetch`   | the global `fetch`          | The transport. Supply your own to add credentials, set a base URL, or route through a service binding. |
| `options` | `{ base: '/api/billing' }`  | `base` is the billing routes' path or URL: Payload's API route plus the plugin's `basePath`.            |

Requests are sent with `cache: 'no-store'` and `credentials: 'same-origin'`. Every method resolves
to a `Result`, never throws: `{ ok: true, value }`, or `{ ok: false, error: { code, message } }`
with the route's error, `UNAVAILABLE` when billing could not be reached, or `INVALID_RESPONSE` when
the response does not match your catalog.

### Signed-in calls (browser)

| Method                                               | Route                                  |
| ---------------------------------------------------- | -------------------------------------- |
| `getCatalog()`                                       | `GET catalog`                          |
| `getAccounts()`                                      | `GET accounts`                         |
| `buyPack(accountId, pack, { currency?, provider? })` | `POST credit-packs/checkout` → `{ url }` |
| `buyOffer(accountId, offer, key)`                    | `POST offers/purchase`                 |
| `checkoutPlan(accountId, plan, annual, returnUrl?)`  | `POST subscriptions/checkout` → `{ url }` |
| `openPortal(accountId, returnUrl?)`                  | `POST subscriptions/portal` → `{ url }` |
| `previewChange(accountId, plan)`                     | `POST plan-change` (preview)           |
| `changePlan({ accountId, operation: 'confirm', token })` or `changePlan({ accountId, operation: 'undo' })` | `POST plan-change` |
| `reservation(id)`                                    | `GET reservations/:id`                 |

```ts
const bought = await client.buyPack(accountId, 'starter', { currency: 'eur' })
if (bought.ok) {
	window.location.assign(bought.value.url)
}
```

### Service calls (server)

A server whose transport carries credentials that pass `access.usage` also charges for work:

| Method                | Route          |
| --------------------- | -------------- |
| `debit(request)`      | `POST debit`   |
| `release(reservation)`| `POST release` |

```ts
const service = createBillingClient(
	catalog,
	async (input, init) => {
		const headers = new Headers(init?.headers)
		headers.set('authorization', `users API-Key ${process.env.BILLING_SERVICE_KEY}`)
		return fetch(input, { ...init, headers })
	},
	{ base: 'https://cms.example.com/api/billing' },
)

const charged = await service.debit({
	userId,
	accountId,
	key: `export:${exportId}`,
	meter: 'export',
	quantity: 1,
	reserve: true,
})
if (!charged.ok) {
	// charged.error.code is one of DEBIT_ERROR_CODES, or UNAVAILABLE / INVALID_RESPONSE
}

// ...the work failed: return the held credits.
if (charged.ok && charged.value.reservation !== undefined) {
	await service.release(charged.value.reservation)
}
```

How the service authenticates is up to your Payload auth: the example uses a Payload API key on a
`users` collection with `useAPIKey` enabled. Whatever passes your `access.usage` rule works.

To capture a reservation when the work's result is saved, call `captureReservation(req, operation,
key)` from `payload-payments/plugin` in the hook that saves it, with the same request, so the
capture commits with the result. `operation` is the debit's `key`, and `key` is the reservation id.

## Storefront helpers

Pure functions over the account snapshot, also exported from `payload-payments/client`:

| Function                                  | Returns                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| `sellingCurrencies(snapshot)`             | The catalog currencies some gateway sells packs in, primary first.                         |
| `packPrice(snapshot, pack, currency)`     | `{ kind: 'fixed', amount }`, `{ kind: 'converted' }` (priced at checkout), or `undefined`. |
| `formatMoney(amount, currency, locale?)`  | Minor units formatted by the currency's own digits: cents, or whole yen.                   |
| `packContents(grants, locale?)`           | What a pack issues, such as `1,500 Credits + 250 Bonus credits (expire after 90 days)`.    |

```ts
const snapshot = (await client.getAccounts()).value
for (const currency of sellingCurrencies(snapshot)) {
	for (const pack of snapshot.catalog.creditPacks) {
		const price = packPrice(snapshot, pack, currency)
		if (price?.kind === 'fixed') console.log(pack.label, formatMoney(price.amount, currency))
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

export const { BillingProvider, useBillingAccount, useBillingAction, useBillingFeature, useBillingLimit } =
	createBillingHooks(client.getAccounts, ['export'] as const)
```

Mount one `BillingProvider` per signed-in session. It loads the snapshot, reloads it when the
window regains focus, and reloads it when the next date in it passes (a period end, a trial end, a
grant expiry, a daily limit reset).

| Hook                       | Returns                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------- |
| `useBillingAccount()`      | `{ snapshot, refresh, billing, payer, credits }`. `snapshot` is `undefined` while loading, then a `Result`. |
| `useBillingAction(meter)`  | `{ meter, access }`: the meter's catalog entry and the payer's `actions[meter]` (`code`, `message`, `dailyRemaining`, `resetsAt`). |
| `useBillingFeature(key)`   | Whether the payer has the feature. `false` until loaded.                                             |
| `useBillingLimit(key)`     | The payer's limit, or `undefined` until loaded.                                                      |

```tsx
function ExportButton() {
	const { access } = useBillingAction('export')
	const { refresh } = useBillingAccount()
	return (
		<button disabled={access?.code !== 'AVAILABLE'} title={access?.message} onClick={() => runExport().then(refresh)}>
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
