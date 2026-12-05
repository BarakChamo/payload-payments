# Changelog

## 0.3.3 (2026-12-05)

### Fixed

- The account Billing tab (`admin.accountView`) failed with "The billing plugin is not installed in
  this config." on a Next.js host, where the admin view's copy of the plugin is bundled apart from
  the config's. Billing now recognizes its context by a brand shared across copies, so the host no
  longer needs `payload-payments` in `serverExternalPackages`.

## 0.3.2 (2026-12-05)

### Added

- Each `GET <base>/accounts/:id/ledger` row carries `display: { label, credits }`, the label and
  rounded credit change the balance's `history` shows, and `activity`, `false` for a capture's
  bookkeeping row. A paged history now matches the snapshot without copying its rules.
- `BillingProvider` takes `initial`, a snapshot read on the server (such as `getAccounts` through
  `forwardingFetch`). The first render shows it and the mount-time load is skipped; focus and
  date-driven reloads are unchanged. `BillingProviderProps` and `BillingSnapshot` are exported, and
  `children` is optional.

## 0.3.1 (2026-12-05)

### Fixed

- `serviceBillingClient` reported `NOT_A_MEMBER` and `NO_BILLING_ACCOUNT` as `kind: 'unavailable'`.
  Both are the payer's situation (an account the user does not belong to, or no account to bill),
  so they are now `kind: 'payer'` and in `PAYER_CODES`. `BILLING_BUSY` stays `unavailable`, since a
  retry can succeed.

## 0.3.0 (2026-12-05)

### Upgrading

Generate and run a migration after upgrading: the ledger gains two nullable columns,
`reservedUntil` and `onFailure`. Nothing needs backfilling.

### Added

- Reservations have a lifecycle. `capture` (all of a reservation, or `quantity` units), `release`,
  `fail` and `extend` are available on `createAccountAccess`, over HTTP at
  `POST <base>/reservations/:id/capture|release|fail|extend`, and on the clients. A reservation has
  its own terms, `ttlMinutes` (at most a day) and `onFailure` (`release`, `capture` or
  `{ capture: n }`), set per meter in the catalog or per call. Expiry is failure: a reservation
  nobody ends is failed under its policy when it lapses.
- `GET <base>/reservations/:id` answers the whole reservation: `status`, `capturedQuantity`,
  `expiresAt` and `onFailure`, alongside `released`.
- An account's history over HTTP: `GET <base>/accounts/:id/ledger` (newest first, a page at a
  time), `/payments` and `/subscription`, for the account's members and staff.
- `payload-payments/client`: `serviceBillingClient` for servers holding the service key,
  `forwardingFetch` for server-side rendering, the history reads on `createBillingClient`, `gate`
  for checking the account snapshot before calling the server, and label helpers
  (`priceLabel`, `planPriceLabel`, `packLotsLabel`, `creditsPerPeriodLabel`).
- `payload-payments/plugin`: `requireFeature`, `requirePlan` and `requireMeter` access functions
  and `withBilling` for endpoints, all for the session's payer.
- The `charges` plugin option: creating a document in a host collection pays for its work, by
  capturing a reservation named in the hidden `billingReservation` field or by charging in the
  write's transaction.
- Billed Payload jobs: `billing.queue` reserves a job's cost and queues it, refusing an account
  that cannot pay. `billedTask` and `billedWorkflow` capture on success and fail the reservation
  after the last retry.
- `payload-payments/admin`: an account billing tab for Payload 4's admin, enabled with
  `admin: { accountView: true }`.
- [Async work](docs/async-work.md), a guide to reservations for work that finishes later.

### Changed

- Staff who adjust credits (`access.adjust`) may release a reservation, as well as the service
  account.
- `debit` can join a request's transaction, so a charge commits or rolls back with the request's
  own writes.

## 0.2.0 (2026-12-04)

### Changed

- **Breaking:** `POST <base>/payments`, where staff record a payment by hand, requires a `key`. The
  same key answers the first payment with `replayed: true` instead of granting the pack again, so a
  double-click or a client retry no longer pays out twice; a key used for another account, pack or
  currency answers `409 KEY_CONFLICT`.
- The gateway contract's `RefundRequest` carries `refunded`: what billing had already refunded of
  the payment before the request. A gateway that charged more than the quote converts from it.
  Gateways that ignore it need no change; code that calls a gateway's `refund` itself must pass it.
- Stripe: pack line items and synced plan and overage prices are tax-exclusive. The next
  `syncStripeCatalog` marks existing prices with no tax behavior exclusive in place, and replaces a
  tax-inclusive one with a new price under the same lookup key. Without `automaticTax`, nothing a
  buyer pays changes.
- Stripe: a refund of everything left on a payment sends no amount, so Stripe refunds the rest of
  the charge. Each refund billing asks for carries its amount in `metadata.billingRefund`.
- Staff and service routes (`/debit`, `/release`, `/payments`, `/payments/:reference/refund`)
  refuse a request that carries cookies and no `Authorization` header unless its `Origin` is one of
  the `hosts`, as the routes for signed-in buyers already did. A cross-site form or script can no
  longer act on a signed-in staff member's session. Callers that authenticate by header are
  unaffected.

### Fixed

- An offer purchase that lost its ledger position to a concurrent write (a debit, or another
  purchase on the same account) granted the plan access without charging for it, on every
  database. It now retries at the next position and charges once.
- A billing write inside the host's transaction (`captureReservation`, or
  `createAccountAccess(catalog).grant` with `req`) that lost a race committed on its own after
  Payload had rolled back the host's transaction, so a reservation could be captured while the
  work it paid for was discarded. It now fails, for the transaction's owner to retry.
- A staff adjustment stored every field of the request, so a removal of one credit that also
  carried `lots` issued those lots, and an adjustment could set `draws`, `payment`, `debt`,
  `offer` or its own `sequence`. An adjustment now stores only the account, credits, credit type,
  expiry, reason, note and key staff entered, with the lots or draws billing derives from them.
- Stripe: a card-network inquiry that closed in the merchant's favour (`warning_closed`), or a
  dispute that was `prevented`, left the payment's credits frozen for good, because only `won` and
  `lost` counted as closed. Both now release the credits like a won dispute, and every Stripe
  dispute status maps to a dispute state.
- Stripe: a subscription event was recorded for the account named in the subscription's
  `billingAccount` metadata before its customer was checked. Databases that share one Stripe
  account receive each other's events, and account ids repeat across them, so one database could
  record another's subscription, and its plan, for an unrelated account. Subscriptions are now
  matched only through the customer billing created for the account; one for a customer this
  database did not create is ignored, as documented.
- A billing write made with the host's request (`captureReservation`, or a grant with `req`) left
  billing's runtime flag on that request's `context`, so a later ledger write on the same request,
  such as a staff adjustment, skipped the staff checks and stored a row without a sequence. The
  request's context is now restored after each billing write.
- Ledger rows require their `sequence` and `revision`, so a row that missed billing's hook is
  refused instead of stored at no position. This is a schema change: on Postgres and SQLite, run
  your migrations to make both columns `NOT NULL`. Every row billing writes already has them.
- Stripe: `invoice.paid` was decided from the event's copy of the invoice, whose shape follows the
  webhook endpoint's API version. On an endpoint older than `2025-03-31.basil` the copy has no
  `parent`, so paid invoices were skipped and no paid periods recorded. The invoice is now read
  from Stripe first, as subscriptions and payments already are.
- Stripe: a partial refund of a payment Adaptive Pricing converted was sent in the quote's
  currency to a charge in another currency, so it refunded the wrong amount. Refunds are now
  converted to the currency charged.
- Stripe: a dispute was decided by the status its event carried, so a `charge.dispute.created`
  delivered after the dispute had closed reopened it and froze the credits again. Disputes are now
  decided by their current state, read from Stripe; a failed lookup answers the event with a 400,
  so Stripe delivers it again.

### Added

- Stripe: `automaticTax` in `stripeBilling`'s settings has Stripe Tax add tax on top of every price
  at Checkout, for packs and subscriptions, and saves the buyer's address to the customer for
  renewal invoices. Billing still records, compares and refunds the price before tax. A pack is
  confirmed by the session's subtotal, a refund returns its share of the tax, and a refund made in
  the Stripe Dashboard reverses its pre-tax share. See [Tax](docs/stripe.md#tax).
- A refund or dispute notice for money billing did not take, such as a Stripe subscription
  invoice, was acknowledged without a trace. Billing now logs it, a dispute as a warning since it
  still needs a response at the provider.
- Stripe: `radar.early_fraud_warning.created` is logged as a warning naming the charge and fraud
  type, so an operator can review and refund it before it becomes a dispute.
- Collection overrides:
  - Laying billing's fields out in rows, collapsibles or unnamed tabs no longer fails as "dropped
    billing fields".
  - An override that removes a unique constraint billing relies on is refused.
  - Billing's `beforeValidate` and `beforeChange` hooks are re-applied after the host's, so an
    override that replaces `hooks` can no longer remove the staff checks or the pack checks. A host
    hook on these collections now runs before billing's instead of after.

## 0.1.2 (2026-12-04)

### Fixed

- Stripe customers are no longer created with an idempotency key built from the account id. Account
  ids repeat across databases that share one Stripe account (previews, local development, tests),
  so within Stripe's 24-hour key window a second database's first checkout either failed with
  `StripeIdempotencyError` or was handed the other database's customer.
- A refund request with an invalid body answers `400 INVALID_REQUEST` instead of
  `404 UNKNOWN_PAYMENT`, and a request with no body refunds everything not yet refunded, as
  documented.

## 0.1.1 (2026-12-04)

### Fixed

- A subscription notice replayed while the original is still being applied no longer answers 503
  on MongoDB. When the two collide in a write conflict (`TransientTransactionError`), the notice is
  applied again, up to four attempts, instead of asking the provider to redeliver it.

## 0.1.0 (2026-12-04)

First release. Supports Payload 4 (beta) and Payload 3 (3.94 or later) from one package, on
Postgres, SQLite and MongoDB.

### Billing model (`payload-payments`)

- `defineBilling`: a typed catalog of meters, plans, features, credit types, credit packs, offers,
  transitions, currencies and reversal policies, checked when it loads.
- Debits paid in a fixed order: meter allowance, period credits, credit lots by priority and
  expiry, then billed overage.
- Credit lots with per-type priority and expiry, a deterministic ledger fold, debt repaid from new
  credits, and frozen lots for disputed payments.
- Pack quotes in several currencies, from explicit price points or converted through a rate source,
  with currency codes accepted in any case and stored in lower case.

### Payload plugin (`payload-payments/plugin`)

- `billingPlugin`: eight collections (ledger, balances, payments, credit packs, paid periods, access
  grants, customers, subscriptions), the billing endpoints and a pack seed step. Every collection
  can be renamed and overridden; the base path and admin group are configurable.
- Accounts and permissions through two host-supplied interfaces, `BillingAccounts` and
  `BillingAccess` (with `roleAccess` for the common three-role setup). No auth library is imported.
- An append-only ledger with per-account sequence numbers, idempotent keys, cached balance
  snapshots, reservations with capture and release, and lazy expiry of credit lots.
- Concurrent spends, offer purchases and boot seeds serialize on every database. A MongoDB write
  conflict (`TransientTransactionError`) is retried like a taken sequence or key.
- Code-owned and admin-managed credit packs, offers bought with credits, and time-limited access
  grants.
- `createAccountAccess`: server-side reads, grants, credits, spends, offers and product-run
  payments.

### Payment gateways (`payload-payments/gateway`)

- The `PaymentGateway` contract, with no Payload code: hosted checkout, lookups, signed notices,
  acknowledgement and optional refunds.
- The plugin runs every gateway's flow: checkout, a notice route per provider, decisions by lookup,
  refunds and disputes once per provider event, and a scheduled reconcile run for lost notices.
- Payments first confirmed long after their quote expired, or in another amount or currency, grant
  nothing and are logged for an operator.
- Helpers: `defineGateway`, `gatewayFetch`, `resultCodeReader`, `hmac` and `constantTimeEqual`.
- `payload-payments/gateway/testing`: the `describeGatewayContract` suite and a deterministic
  `testGateway`.

### Subscriptions

- The `SubscriptionProvider` interface: hosted checkout, portal, plan changes, usage reporting,
  notices and account renames.
- Plan changes previewed as quotes sealed with a key derived from the Payload secret, confirmed
  exactly as shown, and undone. Trials once per account.
- Paid periods and current trials decide an account's plan.

### Stripe (`payload-payments/stripe`)

- `stripeBilling`: a payment gateway (Checkout with the quote inline, Adaptive Pricing confirmed in
  the source currency, refunds and disputes) and a subscription provider (subscription Checkout,
  the customer portal, prorated plan changes and subscription schedules, paid invoices, meter-based
  overage) sharing one webhook URL.
- `syncStripeCatalog`: creates the products, prices and meters a catalog needs, never deleting
  anything.

### Clients

- `payload-payments/client`: a typed fetch client for every route, and storefront helpers.
- `payload-payments/react`: a billing snapshot provider and hooks for actions, features and limits.
- `payload-payments/http` and `payload-payments/changes`: the wire schemas.
