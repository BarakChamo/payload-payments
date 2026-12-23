# Configuration

`billingPlugin(options)` from `payload-payments/plugin` installs billing into a Payload config.

```ts
import { billingPlugin, roleAccess, fixedRates } from 'payload-payments/plugin'

billingPlugin({
	catalog, // required
	accounts, // required
	access, // required
	hosts: ['app.example.com'], // required
	payments: [],
	subscriptions: undefined,
	reconcile: undefined,
	fraudWarnings: 'log',
	rates: undefined,
	seedPacks: [],
	charges: {},
	collections: {},
	endpoints: { basePath: '/billing' },
	admin: { group: 'Billing' },
	disabled: false,
})
```

## Options

| Option          | Type                                                           | Default    | Description                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | -------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog`       | `BillingCatalog`                                               | (required) | The catalog from `defineBilling`, code-owned credit packs included. See [The catalog](#the-catalog).                                                                                                                                                                                                                                                          |
| `accounts`      | `BillingAccounts`                                              | (required) | Where billing accounts live and who belongs to them. See [Accounts](#accounts).                                                                                                                                                                                                                                                                               |
| `access`        | `BillingAccess`                                                | (required) | Who may read records, adjust credits, manage the catalog, take payments and record usage. See [Access](#access).                                                                                                                                                                                                                                              |
| `hosts`         | `string[]`                                                     | (required) | Hostnames a purchase may come from and return to. `*` matches any run of characters except `/`, such as `*.example.com`.                                                                                                                                                                                                                                      |
| `payments`      | `PaymentGateway[]`                                             | `[]`       | Credit-pack payment gateways. A checkout uses the first one that charges in its currency, or the one it names.                                                                                                                                                                                                                                                |
| `subscriptions` | `SubscriptionProvider`                                         | none       | Bills plans and overage. Without one, every account is on the catalog's free plan and the subscription routes answer `BILLING_DISABLED`.                                                                                                                                                                                                                      |
| `reconcile`     | `{ secret: string; batch?: number }`                           | none       | Mounts `<basePath>/payments/reconcile`, guarded by `Authorization: Bearer <secret>`. `batch` is payments per run, 25 by default.                                                                                                                                                                                                                              |
| `fraudWarnings` | `'log' \| 'flag' \| 'hold'`                                    | `'log'`    | What a gateway's early fraud warning does to the payment it names. `log` tells an operator; `flag` also sets the payment's `review` to `flagged` for staff; `hold` also freezes its unspent credits until staff release it (`POST <basePath>/payments/:reference/release-review`) or refund it. A warning about a charge billing did not sell is only logged. |
| `rates`         | `RateSource`                                                   | none       | Exchange rates for a catalog with `conversion`. Without it, a pack sells only in currencies it has an explicit price in.                                                                                                                                                                                                                                      |
| `seedPacks`     | `CreditPackInput[]`                                            | `[]`       | Admin-managed starter packs, created at boot when no stored pack holds their key. See [Seed packs](#seed-packs).                                                                                                                                                                                                                                              |
| `collections`   | `Partial<Record<BillingCollection, BillingCollectionOptions>>` | `{}`       | Slugs and overrides per collection. See [Collections](#collections).                                                                                                                                                                                                                                                                                          |
| `endpoints`     | `{ basePath?: string }`                                        | `/billing` | Where the endpoints are mounted under Payload's API route.                                                                                                                                                                                                                                                                                                    |
| `admin`         | `{ group?: string, accountView?: boolean }`                    | `Billing`  | The admin navigation group of the billing collections; `accountView` adds the [account billing tab](#account-billing-tab) (Payload 4).                                                                                                                                                                                                                        |
| `charges`       | `Record<slug, CollectionCharge>`                               | `{}`       | Host collections whose creates pay for their work. See [Charged collections](#charged-collections).                                                                                                                                                                                                                                                           |
| `disabled`      | `boolean`                                                      | `false`    | Installs the collections, so the schema does not change, but no endpoints and no pack seeding.                                                                                                                                                                                                                                                                |

The plugin throws an `InvariantError` at config build when:

- two payment gateways share a provider name, or one is named `manual` (reserved for payments staff
  record by hand);
- a seed pack is invalid, repeats a key, or uses a key a code-owned pack holds;
- a collection override changes the slug, drops a billing field (or moves it into a named group
  or tab), or removes a unique constraint billing relies on.

## The catalog

`defineBilling(input)` from `payload-payments` parses a catalog and types it by its own meter,
plan, limit and feature keys. An invalid catalog throws, listing every problem.

| Field               | Description                                                                                                                                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                | Prefixes every Stripe lookup key and meter event, so several catalogs can share one Stripe account.                                                                                                                                                                                                                         |
| `currency`          | The primary ISO currency code. Plans are priced in it.                                                                                                                                                                                                                                                                      |
| `currencies`        | Further currencies credit packs may be priced in.                                                                                                                                                                                                                                                                           |
| `conversion`        | `{ round: 'minor' \| 'major' }`. Lets packs without a price point in a currency convert the primary price, using `rates`.                                                                                                                                                                                                   |
| `quoteMinutes`      | How long a payment quote can be paid, 30 to 1440 minutes. Default 30.                                                                                                                                                                                                                                                       |
| `accounts`          | Which account types are billed: `personal`, `team` or both.                                                                                                                                                                                                                                                                 |
| `meters`            | Metered actions by key: `label`, `unit`, `credits` per unit, optional `requiresFeature`, optional `gated` (only plans that list the meter in `actions` may use it), optional `reservation` (`ttlMinutes`, `maxTtlMinutes`, `onFailure`), and optional `overage: { unitAmount }` in minor units per unit (decimals allowed). |
| `plans`             | Plans by key: `label`, optional `price: { monthly, annual? }` in minor units, `grants` (`credits` or meter units per period), `limits`, optional `features`, `actions` (per-meter `dailyLimit`), `accounts`, `trialDays` and `enrollment` (`self_serve` or `invite`).                                                       |
| `defaultPlan`       | The plan accounts without a subscription are on. Inferred when exactly one self-serve plan has no price.                                                                                                                                                                                                                    |
| `features`          | Feature labels by key. Plans list the keys they include.                                                                                                                                                                                                                                                                    |
| `transitions`       | Per plan pair: `immediate`, `renewal` or `blocked`. Without an entry, upgrades by monthly price apply now and downgrades at renewal.                                                                                                                                                                                        |
| `creditTypes`       | Credit types by key: `label`, `priority` (lower is spent first) and optional `expiresAfterDays`. Default: one never-expiring `credits` type.                                                                                                                                                                                |
| `defaultCreditType` | The type adjustments and a pack's `credits` shorthand issue. Required with several never-expiring types.                                                                                                                                                                                                                    |
| `bonusCreditType`   | The type a pack's `bonus` shorthand issues.                                                                                                                                                                                                                                                                                 |
| `creditPacks`       | Packs owned by code, by key. Admins see them on sale but cannot edit them.                                                                                                                                                                                                                                                  |
| `integerCredits`    | Credits are whole numbers: costs round up and prorated grants round down.                                                                                                                                                                                                                                                   |
| `reasons`           | Labels for reasons credits come in, beyond the built-in `purchase` and `adjustment`.                                                                                                                                                                                                                                        |
| `offers`            | Time-limited plan access sold for credits: `label`, `plan`, `durationDays`, `credits`.                                                                                                                                                                                                                                      |
| `reversals`         | `refund` and `chargeback` policy for credits already spent (`absorb` or `debt`), and `revokeAccess` (default `true`). Defaults: refund `absorb`, chargeback `debt`.                                                                                                                                                         |

Each plan must define the same `limits`. Grants name only `credits` or a declared meter. A parsed
catalog can be passed to `defineBilling` again.

## Accounts

The plugin does not create users or accounts. The host implements `BillingAccounts`, and billing
reads accounts and memberships only through it. Ids are the host's, passed as strings.

```ts
import type { BillingAccounts } from 'payload-payments/plugin'

export const accounts: BillingAccounts = {
	slug: 'organizations', // the collection billing relationships point at
	byId: async (payload, accountId, req) => ({ id, name, type: 'team' }), // or undefined
	personalFor: async (payload, user) => personalAccount, // created on first use; must be safe under races
	memberships: async (payload, userId) => [{ account, role: 'owner', canManage: true }],
	membershipIn: async (payload, userId, accountId) => membership, // or undefined
	userById: async (payload, userId) => ({ id, name }), // or undefined
	session: async (payload, headers) => ({ user, activeAccountId: null }), // or undefined
}
```

| Member         | Description                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `slug`         | The account collection. Billing collections relate to it, and store ids in its id type (serial, text or ObjectId).                            |
| `byId`         | An account as billing reads it (`{ id, name, type }`), or `undefined`.                                                                        |
| `personalFor`  | The user's personal account. Called whenever billing needs one, so create it lazily and idempotently.                                         |
| `memberships`  | Every account the user belongs to, with their `role` and whether they `canManage` it (change plans, buy credits).                             |
| `membershipIn` | One membership, or `undefined` when the user is not a member.                                                                                 |
| `userById`     | A user by id, used by service debits that name a `userId`.                                                                                    |
| `session`      | The signed-in caller of a request, from its headers, and the account they selected (`activeAccountId`, or `null` for their personal account). |

When the host renames an account, call `accountRenamed(payload, accountId)` from
`payload-payments/plugin`, so the subscription provider's customer keeps the new name.

The [accounts and access example](../examples/accounts-and-access) implements both interfaces over
plain Payload collections.

## Access

`BillingAccess` names a rule for each capability billing guards. A rule is
`(req: PayloadRequest) => boolean | Promise<boolean>`, independent of Payload's access types.

| Capability | Guards                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| `read`     | Reading billing's collections in the admin and REST API, any account's history routes, and the account billing tab.         |
| `adjust`   | Recording a credit adjustment by hand, resetting a cached balance, or releasing a reservation.                              |
| `catalog`  | Creating and editing credit packs and access grants.                                                                        |
| `payments` | Recording a payment taken outside the app (`POST <basePath>/payments`), refunding a payment, and releasing one from review. |
| `usage`    | Service debits (`POST <basePath>/debit`), and reading, ending and extending reservations.                                   |

`roleAccess({ staff, admin, service })` builds the common setup from three rules: staff `read` and
`adjust`, admins also manage the `catalog` and `payments`, and the service account records `usage`.
Write the object by hand to split capabilities differently, for example to let a finance role
refund without editing the ledger.

Account managers (members whose membership has `canManage`) may buy packs and offers and manage
subscriptions for their accounts. That check uses `BillingAccounts`, not `BillingAccess`.

## Hosts

`hosts` lists the hostnames browser purchases may come from. Checkout, offer purchase, subscription
checkout, portal and plan-change requests must carry an `Origin` header whose host matches, over
`https:`. Plain `http:` is accepted only for `localhost` and `*.localhost`. The checkout returns the
buyer to that origin.

Staff and service routes (debits, reservations, manual payments, refunds and reviews) apply the same
check to a request that carries cookies and no `Authorization` header: that is what a browser sends
on its own, and what a cross-site form or script would send with a signed-in staff member's session.
Services that authenticate by header, such as an API key, are not affected.

## Collections

| Name            | Default slug            | Holds                                                            |
| --------------- | ----------------------- | ---------------------------------------------------------------- |
| `ledger`        | `billing-ledger`        | Append-only ledger rows                                          |
| `balances`      | `billing-balances`      | Cached balance snapshots, one per account                        |
| `payments`      | `billing-payments`      | Payment records with their quote, status, references and refunds |
| `creditPacks`   | `billing-credit-packs`  | Admin-managed credit packs                                       |
| `paidPeriods`   | `billing-paid-periods`  | Periods a subscription invoice paid for                          |
| `accessGrants`  | `billing-access-grants` | Time-limited plan access (offers and grants)                     |
| `customers`     | `billing-customers`     | Each account's customer reference at each provider               |
| `subscriptions` | `billing-subscriptions` | What the subscription provider reported about each account       |

Rename a collection with `slug`, and change it with `overrides`:

```ts
billingPlugin({
	// ...
	collections: {
		ledger: { slug: 'wallet-ledger' },
		payments: {
			overrides: (defaults) => ({
				...defaults,
				admin: { ...defaults.admin, hidden: true },
				fields: [...defaults.fields, { name: 'invoiceNumber', type: 'text' }],
			}),
		},
	},
})
```

An override receives billing's collection config and returns yours. Keep billing's fields, their
unique constraints and the slug; anything else throws at config build. You may lay billing's fields
out in rows, collapsibles and unnamed tabs, add fields, and add hooks. Billing's own
`beforeValidate` and `beforeChange` hooks are re-applied after yours whatever the override does
with `hooks`, so what is stored is what billing checked. Billing code reads the installed slugs, so
renamed collections work everywhere. `DEFAULT_SLUGS` exports the defaults.

Billing's own code states `overrideAccess` on every Local API call. Through the admin UI and the
REST API, the collections follow `access`:

- ledger rows are never edited or deleted; callers with `adjust` may create one, which is a staff
  adjustment;
- a balance snapshot can only be deleted (by `adjust`), which rebuilds it from the ledger on the
  next read;
- payments, subscriptions, customers and paid periods are read-only (`read`);
- credit packs and access grants are edited by `catalog`.

## Charged collections

`charges` makes creating a document in one of your collections pay for the work it records. Billing
adds its hooks after yours.

```ts
billingPlugin({
	// ...
	charges: {
		// The API reserved a render; saving its result captures the reservation.
		renders: {
			mode: 'reservation',
			meter: 'render',
			key: (data) => `render:${data.job}`,
		},
		// Saving an export charges for its pages.
		exports: {
			mode: 'debit',
			meter: 'render',
			quantity: (data) => data.pages,
			key: (data) => `export:${data.job}`,
			account: (data) => data.team, // optional
		},
	},
})
```

**Reservation mode.** The create names a reservation, made earlier by `POST <base>/debit` with
`reserve` or by `reserve`, in the hidden virtual field `billingReservation` (rename it with
`field`). Billing refuses the write unless the reservation is held, was made for `key(data)` on the
same meter, and belongs to the write's payer. It then captures the reservation in the write's
transaction: all of it, or `quantity(data)` units. A failed write leaves the reservation to its
owner, who fails or releases it, or it lapses.

**Debit mode.** Billing charges `quantity` units (1 by default) to the payer under `key(data)` in
the write's transaction, so a rolled-back write is not charged and a repeated key is charged once. A
refused charge refuses the write with the debit's status: 402 `INSUFFICIENT_CREDITS`, 403
`FEATURE_LOCKED`, 429 `QUOTA_EXHAUSTED`, and so on. On a database without transactions billing
reserves instead (`ttlMinutes`, `onFailure`), captures once the write is stored, and releases the
reserve when the write fails over REST. Otherwise the reserve lapses and is failed under
`onFailure`.

**Who pays.** `account(data, req)` when it returns an account. Otherwise a member's write is paid by
their session's payer. A write by staff, the service account or server code (no user) is paid by
the reservation's account, and in debit mode it must name an account. The key check always applies.

Payload 3 with MongoDB is not supported for charged collections: its adapter fails these
transactional writes with `NoSuchTransaction` (see TESTING.md). Payload 4 with MongoDB, and Payload
3 with Postgres or SQLite, work.

## Account billing tab

On Payload 4, `admin: { accountView: true }` adds a Billing tab to each document of your accounts
collection. The tab comes from `payload-payments/admin`, so regenerate the import map afterwards
(`payload generate:importmap`). Staff that `access.read` allows see:

- the account's plan and subscription;
- balances by credit type, with the next expiry;
- held reservations, each with a Release button (for callers `access.usage` or `access.adjust`
  allows);
- the newest ledger rows and payments, with links to the full lists and to record an adjustment.

Anyone else sees a refusal. Leave the option off on Payload 3: everything else works there.

## Endpoints

`endpoints.basePath` (default `/billing`) is joined to Payload's API route, so the defaults are
under `/api/billing`. With a Next.js `basePath`, the notice URLs billing gives gateways and the
Billing tab's links include it. See [HTTP API](http-api.md) for each route.

## Rates

A `RateSource` is `{ name, rate({ from, to }) }`, returning `Result<{ value, source },
GatewayError>` where `value` is units of `to` per unit of `from`. `fixedRates(name, { eur: 0.92 })`
serves fixed rates from the primary currency, such as rates an operator publishes daily. A missing
pair answers `RATE_UNAVAILABLE` at checkout.

## Seed packs

```ts
billingPlugin({
	// ...
	seedPacks: [{ key: 'boost', label: '250 credits', credits: 250, price: 1000 }],
})
```

Each boot creates every seed pack whose key no stored pack holds; list order is the default
`sortOrder`. Seeding never changes an existing pack, so admins own packs once they exist.

A pack has a lower snake case `key` that never changes, a `label`, a primary `price` in minor units,
optional `prices` per further currency, an optional `sortOrder`, and its credits stated once:
`grants` by credit type, or the shorthand `credits` (the default type) plus optional `bonus` (the
bonus type).

## Database migrations

The plugin adds collections, so generate and run migrations as you would for your own collections
after installing or upgrading it. Generate them with the plugin installed, with the same options
you deploy with.

These releases changed the schema. Generate and run a migration when you upgrade past one; nothing
needs backfilling.

| Release | Change                                                                                                                            |
| ------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 0.4.0   | Payments gain a required `review` select (default `none`). The ledger gains a `review` entry kind and a nullable `review` select. |
| 0.3.0   | The ledger gains two nullable columns, `reservedUntil` and `onFailure`.                                                           |
| 0.2.0   | The ledger's `sequence` and `revision` become required.                                                                           |

The [changelog](../CHANGELOG.md) has each release's full upgrade notes.
