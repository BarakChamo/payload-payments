# HTTP API

The plugin mounts its endpoints under Payload's API route plus `endpoints.basePath`. With the
defaults that is `/api/billing`; this page writes it as `<base>`. The request and response schemas
are exported from `payload-payments/http` (and `payload-payments/changes` for plan changes), and
`createBillingClient` (see [Client and React](client.md)) calls the session, manager and service
routes. The staff, webhook and reconcile routes have no client method.

## Authentication

Routes authenticate in one of these ways:

| Kind           | How                                                                                                                                                                                                                                                                        |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Public**     | No authentication.                                                                                                                                                                                                                                                         |
| **Session**    | The caller signed in through Payload (`req.user`). `GET <base>/accounts` reads the caller through `BillingAccounts.session` instead.                                                                                                                                       |
| **Manager**    | A session whose user `canManage` the account named in the body, from a browser on one of the plugin's `hosts` (the `Origin` header).                                                                                                                                       |
| **Capability** | A request that passes one of the `BillingAccess` rules, such as `usage` for the service account or `payments` for staff. A request that carries cookies and no `Authorization` header must also come from one of the `hosts`, or it is refused with `400 INVALID_REQUEST`. |
| **Signed**     | Verified by the provider's gateway or the reconcile secret.                                                                                                                                                                                                                |

Errors have one shape:

```json
{ "error": { "code": "INSUFFICIENT_CREDITS", "message": "…", "required": 5, "available": 2 } }
```

`message` is safe to show. `required` and `available` appear only on `INSUFFICIENT_CREDITS`.

A capability route answers `403 FORBIDDEN` when its rule refuses the caller. Common refusals on
manager routes:

| Status | Code              | Why                                                                      |
| ------ | ----------------- | ------------------------------------------------------------------------ |
| 401    | `UNAUTHENTICATED` | No signed-in user.                                                       |
| 400    | `INVALID_REQUEST` | The body is invalid, or the `Origin` is not one of the plugin's `hosts`. |
| 403    | `FORBIDDEN`       | The user does not manage the account, or its type is not billed.         |

## Routes

| Method       | Path                                        | Auth                      | Purpose                                         |
| ------------ | ------------------------------------------- | ------------------------- | ----------------------------------------------- |
| `GET`        | `<base>/catalog`                            | Public                    | The public catalog and packs on sale            |
| `GET`        | `<base>/accounts`                           | Session                   | The caller's accounts, balances and access      |
| `GET`        | `<base>/accounts/:id/ledger`                | Member, `read`            | The account's ledger, newest first              |
| `GET`        | `<base>/accounts/:id/payments`              | Member, `read`            | The account's payments, newest first            |
| `GET`        | `<base>/accounts/:id/subscription`          | Member, `read`            | The account's subscription                      |
| `POST`       | `<base>/debit`                              | `usage`                   | Charge an account for work                      |
| `GET`        | `<base>/reservations/:id`                   | Session (member), `usage` | A reservation now                               |
| `POST`       | `<base>/reservations/:id/capture`           | `usage`                   | Keep all or part of a reservation               |
| `POST`       | `<base>/reservations/:id/release`           | `usage` or `adjust`       | Refund a reservation                            |
| `POST`       | `<base>/reservations/:id/fail`              | `usage`                   | End a reservation under its failure policy      |
| `POST`       | `<base>/reservations/:id/extend`            | `usage`                   | Move a reservation's expiry                     |
| `POST`       | `<base>/release`                            | `usage`                   | Refund a reservation (the original route)       |
| `POST`       | `<base>/credit-packs/checkout`              | Manager                   | Start a credit-pack checkout                    |
| `POST`       | `<base>/offers/purchase`                    | Manager                   | Buy an offer with credits                       |
| `POST`       | `<base>/payments`                           | `payments`                | Record a payment taken outside the app          |
| `POST`       | `<base>/payments/:reference/refund`         | `payments`                | Refund a payment                                |
| `POST`       | `<base>/payments/:reference/release-review` | `payments`                | End a payment's fraud review                    |
| `POST`       | `<base>/subscriptions/checkout`             | Manager                   | Start a subscription checkout                   |
| `POST`       | `<base>/subscriptions/portal`               | Manager                   | Open the provider's billing portal              |
| `POST`       | `<base>/plan-change`                        | Manager                   | Preview, confirm or undo a plan change          |
| `POST`       | `<base>/providers/:name/webhook`            | Signed                    | A provider's notices                            |
| `GET`/`POST` | `<base>/payments/reconcile`                 | Bearer secret             | Settle pending payments (with `reconcile` only) |

With `disabled: true`, none of these are mounted.

## Catalog and accounts

### `GET <base>/catalog`

The public catalog: plans (with prices, grants, limits, features, eligible account types), meters,
credit types, offers, currencies, and the credit packs on sale (code-owned and admin-managed, in
storefront order) with their price points and lots. Parse it with
`billingSchemas(catalog).catalog`.

### `GET <base>/accounts`

The signed-in caller's billing snapshot. `401 UNAUTHENTICATED` without a session; `403
NOT_A_MEMBER` when the session selected an account the user does not belong to.

```ts
{
	payerId: string | null, // the selected account, or the personal account
	accountTypes: ('personal' | 'team')[],
	accounts: BillingAccount[], // every account the user belongs to
	catalog: Catalog, // as GET <base>/catalog
	subscriptions: { provider: string, portal: boolean } | null,
	providers: { name: string, currencies: string[] }[], // gateways and the catalog currencies each sells in
}
```

Each `BillingAccount` has:

- **Identity:** `id`, `name`, `type`, `role`, `canManage`.
- **Plan:** `plan`, `status`, `trialEnd`, `cancelsAt`, `paidThrough`, `scheduledChange`,
  `eligiblePlans`, `periodEnd`.
- **Credits:**
  - `spendableCredits`, `purchased`, `heldCredits`, `includedGrant` and `debt`;
  - `balances`: per credit type, with its next expiry;
  - `remaining`: period `credits`, and meter allowances under `meters`. Only meters the plan
    includes units of appear in `meters`: a free plan with none sends `{}`, so treat each meter as
    possibly absent (no allowance; every use costs credits).
- **Access:** `features`, `limits`, `accessGrants`, and `actions`: per meter, `code`
  (`AVAILABLE`, `FEATURE_LOCKED`, `QUOTA_EXHAUSTED` or `INSUFFICIENT_CREDITS`), `message`,
  `dailyRemaining` and `resetsAt`.
- **History:** `history`, the recent ledger activity.

Parse it with `billingSchemas(catalog).accounts`, which types plan, meter, limit and feature keys
by your catalog.

## History

Any member of an account reads its history; a caller `access.read` allows (staff) reads any
account's. Anyone else gets `403 FORBIDDEN`, a caller who is not signed in `401 UNAUTHENTICATED`,
and an invalid `cursor` or `limit` `400 INVALID_REQUEST`.

### `GET <base>/accounts/:id/ledger?cursor&limit`

The account's ledger rows, newest first, `limit` at a time (50 by default, at most 200). Pass
`nextCursor` back as `cursor` for the next page; it is `null` on the last. Parse it with
`historyPageSchema`:

```ts
{
	entries: [{
		id, sequence, kind, createdAt,
		operation?, meter?, quantity,
		included, periodCredits, purchasedCredits, overage, // what usage and spends drew
		credits, // what purchases and adjustments added (negative to remove)
		debt, reason?, label?, offer?, payment?, note?,
		counted, // false for backfilled rows that never counted toward the balance
		activity, // false for a capture's bookkeeping row
		display: { label, credits }, // as the balance's `history` shows the row
	}],
	nextCursor: string | null,
}
```

Members see only the rows that count toward the balance. Rows a backfill placed at a non-positive
`sequence` never counted: staff also see them, after the rest, with `counted: false`.

A reservation, its outcome and any extension are rows here like any other: the hold carries the
debit's key as `operation`, and its outcome is keyed `outcome:<reservation>`.

`display` is the row as the account's activity reads it: the same label and rounded credit change
the balance's `history` shows, so a paged history and the snapshot agree without copying their
rules. `activity` is `false` for a capture's row, which keeps what the reservation already took;
the balance's `history` leaves those out, and an activity view filters on it. The released part of
a reservation is activity.

### `GET <base>/accounts/:id/payments?cursor&limit`

The account's payments, newest first, paged the same way: `{ payments, nextCursor }`, each
`{ reference, provider, status, pack, label, currency, amount, refunded, dispute, review,
credits, createdAt, confirmedAt }` with amounts in minor units. `review` is `none`, `flagged`,
`held` or `released`; see `fraudWarnings`. Parse it with `paymentsPageSchema`.

### `GET <base>/accounts/:id/subscription`

`{ subscription }`: the account's live subscription, else its latest, else `null`. Each has
`provider, plan, status, annual, periodStart, periodEnd, trialEnd, cancelAt, scheduledChange`.
Parse it with `subscriptionResponseSchema`.

## Usage

### `POST <base>/debit`

The service account charges for work. Requires `access.usage`.

```ts
// Metered: the meter's price.
{ userId, accountId?, key, meter, quantity, reserve?, ttlMinutes?, onFailure? }
// Priced by your code.
{ userId, accountId?, key, credits, label, reserve?, ttlMinutes?, onFailure? }
```

With `reserve: true` the debit is held until it is captured, released or failed, or it lapses.
`ttlMinutes` is how long it lasts: the meter's `reservation.ttlMinutes`, or 10, by default, and at
most the meter's `reservation.maxTtlMinutes`, or 1440 (a day). `onFailure` is what it keeps if it
fails or lapses: `'release'` (nothing, the default), `'capture'` (everything) or `{ capture: n }`
(n units, metered only).

`userId` is who did the work. `accountId` is the account that pays; without it, the user's
personal account. `key` (up to 200 characters) makes the debit happen once: a repeat answers the
first result with `replayed: true`.

```ts
// 200
{
	account: { id, type },
	allocation: { included, periodCredits, purchasedCredits, overage },
	replayed: boolean,
	reservation?: string, // with reserve: true
}
```

| Status | Code                   | Why                                                      |
| ------ | ---------------------- | -------------------------------------------------------- |
| 400    | `INVALID_REQUEST`      | Invalid body, or a reserved key prefix.                  |
| 400    | `UNKNOWN_METER`        | The meter is not in the catalog.                         |
| 400    | `INVALID_RESERVATION`  | `ttlMinutes` is too long, or a partial policy is priced. |
| 402    | `INSUFFICIENT_CREDITS` | The account cannot cover it; `required` and `available`. |
| 403    | `FEATURE_LOCKED`       | The plan lacks the feature the meter requires.           |
| 403    | `NOT_A_MEMBER`         | The user does not belong to `accountId`.                 |
| 404    | `NO_BILLING_ACCOUNT`   | No such user or account.                                 |
| 409    | `KEY_CONFLICT`         | The key already paid for a different request.            |
| 429    | `QUOTA_EXHAUSTED`      | The meter's daily limit is used up.                      |
| 503    | `BILLING_BUSY`         | The account stayed contended; retry with the same key.   |

`DEBIT_ERROR_CODES` lists these codes.

### Reservations

Every reservation route answers the reservation as `reservationSchema` parses it:

```ts
{
	id: 'hold:…',
	account, operation, // the debit's key
	meter?, quantity, credits,
	status: 'held' | 'captured' | 'released' | 'expired',
	capturedQuantity, // units its ending kept
	expiresAt, // ISO 8601
	onFailure: 'release' | 'capture' | { capture: n },
	released: boolean, // ended keeping nothing
}
```

A reservation that lapsed is failed under its policy when it is next read, and reads `expired`.

#### `GET <base>/reservations/:id`

For a member of the reservation's account, or a caller `access.usage` allows. `404 NOT_FOUND` when
it does not exist or the caller cannot see it.

#### `POST <base>/reservations/:id/capture | release | fail`

Requires `access.usage`; `release` also accepts `access.adjust`. `capture` keeps everything, or
`{ quantity }` units of a metered reservation, and returns the rest. `release` refunds it whatever
its policy. `fail` keeps what its policy says. Repeating the ending that ended it answers it again;
a different ending is refused.

#### `POST <base>/reservations/:id/extend`

Requires `access.usage`. `{ ttlMinutes }` from now, within the same limit as a new reservation.

| Status | Code                  | Why                                                         |
| ------ | --------------------- | ----------------------------------------------------------- |
| 400    | `INVALID_RESERVATION` | A quantity outside the reservation, or a lifetime too long. |
| 404    | `UNKNOWN_RESERVATION` | No such reservation.                                        |
| 409    | `RESERVATION_ENDED`   | It ended another way, or lapsed.                            |
| 503    | `BILLING_BUSY`        | The account stayed contended; retry.                        |

`RESERVATION_ERROR_CODES` lists these codes.

#### `POST <base>/release`

The original release route, kept as it was: `{ reservation: 'hold:…' }` answers `{ released:
boolean }`, or `404 UNKNOWN_RESERVATION`.

## Commerce

### `POST <base>/credit-packs/checkout`

A manager buys a pack. `{ accountId, pack, currency?, provider? }`. `currency` defaults to the
catalog's primary currency and is accepted in any case; `provider` picks a gateway, otherwise the
first that charges in the currency.

`200 { url }`: send the browser there. After paying, the buyer returns to
`<origin>/?billing=<pack>`.

| Status | Code                   | Why                                                        |
| ------ | ---------------------- | ---------------------------------------------------------- |
| 409    | `BILLING_DISABLED`     | No gateways are configured.                                |
| 400    | `UNSUPPORTED_PROVIDER` | No gateway (or not the one named) charges in the currency. |
| 400    | `UNKNOWN_PACK`         | No pack on sale has the key.                               |
| 400    | `UNSUPPORTED_CURRENCY` | The pack is not sold in the currency.                      |
| 503    | `RATE_UNAVAILABLE`     | The rate source has no rate for the currency.              |
| 502    | a `GatewayError` code  | The gateway did not start the checkout.                    |

### `POST <base>/offers/purchase`

A manager spends credits on an offer. `{ accountId, offer, key }`; the key is scoped to the account,
and a repeat replays the first purchase.

`200 { grant: { plan, expiresAt }, credits, replayed }`.

| Status | Code                   | Why                                                   |
| ------ | ---------------------- | ----------------------------------------------------- |
| 400    | `UNKNOWN_OFFER`        | No such offer.                                        |
| 402    | `INSUFFICIENT_CREDITS` | The account cannot cover it.                          |
| 403    | `OFFER_UNAVAILABLE`    | The offer's plan is not offered to this account type. |
| 409    | `KEY_CONFLICT`         | The key was used for a different purchase.            |
| 503    | `BILLING_BUSY`         | Retry with the same key.                              |

### `POST <base>/payments`

Staff record a payment taken outside the app, such as a bank transfer. Requires
`access.payments`. `{ accountId, pack, key, currency?, providerRef? }`. The payment is recorded
with provider `manual` and confirmed at once, granting the pack's credits.

`key` is an idempotency key, such as the transfer's own id. Sending the same payment again, or
twice at once, answers the first payment with `replayed: true` and grants the pack once; a key
already used for another account, pack or currency answers `409 KEY_CONFLICT`.

`200 { reference, status: 'confirmed', replayed }`. `400 INVALID_REQUEST` without an account, pack
or key; `404 NO_BILLING_ACCOUNT` for an unknown account; `400` with a quote error code for an
unknown pack or unsupported currency.

### `POST <base>/payments/:reference/refund`

Staff refund a confirmed payment. Requires `access.payments`. `{ amount? }` in minor units; the
default, and what an empty body asks for, is everything not yet refunded.

- A gateway with `refund`: the gateway is asked to refund, and the credits are reversed when its
  refund notice arrives. `200 { status: 'requested' }`.
- A manual payment, or a gateway without `refund`: the credits are reversed now.
  `200 { status: 'reversed' }`.

`400 INVALID_REQUEST` (an amount that isn't a positive whole number), `404 UNKNOWN_PAYMENT`,
`409 NOT_REFUNDABLE` (not confirmed, or nothing left to refund), `502` when the gateway refuses.
A payment held for review can be refunded without releasing it first.

### `POST <base>/payments/:reference/release-review`

Staff end a payment's review, such as one a fraud warning opened (the `fraudWarnings` option).
Requires `access.payments`. A held payment's credits are spendable again; a flagged one is marked
released. Answers `200` with the payment as `paymentSummarySchema` parses it (`review: 'released'`).
`404 UNKNOWN_PAYMENT`, `409 NOT_UNDER_REVIEW` when the payment is neither flagged nor held.

## Subscriptions

All three answer `409 BILLING_DISABLED` without a subscription provider.

### `POST <base>/subscriptions/checkout`

`{ accountId, plan, annual?: boolean, returnUrl? }`. `returnUrl` is a path or URL on the calling
origin, defaulting to `/?billing=open`. `200 { url }`.

| Status | Code                  | Why                                                                                                |
| ------ | --------------------- | -------------------------------------------------------------------------------------------------- |
| 400    | `PLAN_UNAVAILABLE`    | The plan has no price (or no annual price), is invite-only, or is not offered to the account type. |
| 409    | `SUBSCRIPTION_EXISTS` | The account already has a live subscription.                                                       |
| 502    | a `GatewayError` code | The provider did not start the checkout.                                                           |

A plan's trial is included only if the account never had one.

### `POST <base>/subscriptions/portal`

`{ accountId, returnUrl? }`. `200 { url }`. `409 BILLING_DISABLED` when the provider has no portal.

<a id="plan-changes"></a>

### `POST <base>/plan-change`

One route, three operations (schemas in `payload-payments/changes`):

```ts
const preview = { operation: 'preview', accountId, plan }
// 200: { kind, plan, currency, amountDue, additionalCredits, effectiveAt, expiresAt, token }

const confirm = { operation: 'confirm', accountId, token }
// 200: { status: 'applied' | 'scheduled' | 'pending_payment', url: string | null }

const undo = { operation: 'undo', accountId }
// 200: { status: 'restored', url: null }
```

The token expires ten minutes after the preview. `409 CHANGE_UNAVAILABLE` when the change is not
allowed now (the message says why), `502 BILLING_UNAVAILABLE` when the provider failed. See
[Subscriptions](subscriptions.md#plan-changes).

## Providers

### `POST <base>/providers/:name/webhook`

One route per gateway and subscription provider name. The body is passed raw to the gateway's
`readNotice`, or to the subscription provider's `receiveNotice` when no gateway has the name.

| Answer                            | When                                                               |
| --------------------------------- | ------------------------------------------------------------------ |
| The gateway's `acknowledgement()` | Applied, ignored, or unrelated and not forwarded.                  |
| `400 BAD_SIGNATURE` / `MALFORMED` | The notice could not be verified or read; nothing changed.         |
| `503 RETRY`                       | Billing or the provider was busy or unavailable; deliver it again. |

See [Payment gateways](gateways.md#the-flow-the-plugin-runs).

### `GET|POST <base>/payments/reconcile`

Mounted only with the `reconcile` option. Requires `Authorization: Bearer <reconcile.secret>`,
compared in constant time; `401 UNAUTHENTICATED` otherwise.

Each call looks up at most `reconcile.batch` (default 25) pending payments that have a checkout and
were created more than two minutes ago, least recently checked first, and settles each one.

```json
{ "checked": 3, "confirmed": 1, "failed": 1, "unchanged": 1, "errors": 0 }
```

See [Scheduling reconcile](scheduling.md).
