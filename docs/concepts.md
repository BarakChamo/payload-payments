# Concepts

## Accounts and payers

Every balance belongs to an **account**, either `personal` (one per user, created on first use) or
`team` (created and joined through the host). Accounts and memberships live in the host's own
collections; billing reads them through the `BillingAccounts` interface (see
[Configuration](configuration.md#accounts)).

A request's **payer** is the account the caller selected (`activeAccountId` in the session), or
their personal account when they selected none. A member whose membership has `canManage` may
change the account's plan and buy credits for it.

## The catalog

The catalog, from `defineBilling`, declares everything billing sells and charges for:

- **Meters**: metered actions, each with a unit and a credit cost per unit.
- **Plans**: what each period grants (credits, or units of a meter used before credits), `limits`
  your code enforces, `features`, per-meter daily limits, a price and an optional trial.
- **Credit types**: kinds of credits with a spending `priority` and an optional expiry.
- **Credit packs**: credits sold for money.
- **Offers**: plan access for a number of days, sold for credits.

The catalog is typed by its own keys, so `meter`, `plan`, `limit` and `feature` arguments are
checked at compile time across the client, the hooks and `createAccountAccess`.

## The ledger

Every change to an account's credits is a **ledger row**, written once under a unique key and never
changed. Each row that affects a balance takes the account's next **sequence** number, so two
writers cannot both spend the same credits: the second fails its insert, rereads the balance and
tries again (or answers `BILLING_BUSY` when contention persists, which the caller retries with the
same key).

Row kinds: `usage` (a debit), `purchase`, `adjustment`, `spend`, `expiry`, `reversal`,
`dispute` and `review`.

The **balance** is a fold of the ledger. `billing-balances` caches the fold per account with the
sequence it reached; a read folds the snapshot plus any later rows, and rebuilds the snapshot when
it is missing or stale. Applying rows in sequence order from any snapshot reaches the same state.

Every key is an **idempotency key**. Debits, grants, spends and offer purchases replay the first
result when called again with the same key, and answer `KEY_CONFLICT` (or `GRANT_KEY_CONFLICT`)
when the key was used for a different request. Key prefixes the runtime writes (`hold:`,
`outcome:`, `stripe:`, `offer:`, `payment:`, `reverse:`, `dispute:`, `review:`, `expire:`) are
refused in caller keys.

## Lots and spending order

Credits are issued in **lots**: an amount of one credit type, with an expiry when the type has
`expiresAfterDays`. A pack issues one lot per credit type it grants.

A debit is paid in this order:

1. the meter's own allowance for the period (plan `grants` in meter units);
2. period credits (the plan's `credits` grant for the period);
3. lots, by ascending credit-type `priority`, then soonest expiry, then oldest;
4. billed overage, only for a metered debit through `POST <basePath>/debit` that is not a
   reservation, when the meter has `overage`, the account has a live subscription, and its provider
   reports usage.

Server-side charges (`createAccountAccess`), billed jobs and charged collections never bill
overage: when credits run out they fail with `INSUFFICIENT_CREDITS`.

When none of these covers the cost, the debit fails with `INSUFFICIENT_CREDITS`, carrying what
was `required` and what was `available`.

Expired lots are written off with an `expiry` row the next time the account's balance is read, and
are never drawn. To write them off promptly, read each account's balance on a schedule.

### Periods

Plan grants renew each **allowance period**: monthly, anchored to the subscription's start for paid
accounts and to the calendar month otherwise. Annual subscriptions still have monthly credit
windows. Daily meter limits (`actions: { meter: { dailyLimit } }`) reset at midnight UTC.

## Reservations

A debit may **reserve** its credits (`reserve: true`): the ledger row holds them while the work
runs, and the response carries a `reservation` id (`hold:...`). Then:

- **capture** it when the work's result is saved: all of it, or part of a metered reservation,
  which returns the rest. Inside a Payload request use `captureReservation(req, operation, key)`,
  so the result and the capture commit together on a transactional database. If a concurrent write
  takes the account's next position first, the capture throws and the request's transaction rolls
  back with it: retry the whole write. Elsewhere, `POST <basePath>/reservations/:id/capture`;
- **release** it to refund it whatever happened (`POST <basePath>/reservations/:id/release`);
- **fail** it when the work fails (`POST <basePath>/reservations/:id/fail`), which keeps what its
  failure policy says;
- **extend** it while the work is still running (`POST <basePath>/reservations/:id/extend`).

A reservation lasts `ttlMinutes`: the call's, its meter's `reservation.ttlMinutes`, or 10. It may
last at most the meter's `reservation.maxTtlMinutes`, or a day. Its failure policy (`onFailure`)
is `'release'` by default (keep nothing), `'capture'` (keep everything) or `{ capture: n }` (keep
n units of a metered reservation).

A reservation nobody ends before it expires counts as failed. Its policy applies when it, or the
account's balance, is next read: with the default policy its credits return, with `'capture'` they
stay spent. Each ending is one ledger row, written once.

## Credit packs

Packs have two owners:

- **Code-owned packs** are the catalog's `creditPacks`. They change only in code and are not stored.
  Their keys are reserved: no stored pack may use one. If a stored pack already holds a key that code
  later claims, code's pack sells and each boot logs the stored one until an admin archives it.
- **Admin-managed packs** live in `billing-credit-packs`. Admins (the `catalog` capability) create,
  reprice and archive them; every new pack and every save of an active one is checked against the
  catalog. A pack's key never changes, and packs are archived (`active` unticked), not deleted, so
  payment history always names the same pack.

The storefront lists both in one order: `sortOrder`, then key.

## Offers and access grants

An **offer** sells access to a plan for `durationDays` at a credit price. The spend and the access
grant are written together; on a database with transactions they commit or fail together, and
elsewhere a retry with the same key writes whatever is missing. Buying an offer again while its
access is active extends it from the current expiry.

An **access grant** gives an account a plan's features and limits until `expiresAt`, without
changing its subscription. Effective features are the union of the base plan's and active grants';
each limit is the largest. Grants do not add credits or daily allowances. Product code issues them
with `createAccountAccess(catalog).grant(...)`, and admins in the `billing-access-grants`
collection.

## Payments

A **payment** records money taken for a credit pack. Its life:

1. **Quote.** The pack is priced in the requested currency (its explicit price point, or the
   primary price converted through `rates`) and a pending payment is created with that quote. The
   quote can be paid for the catalog's `quoteMinutes` (default 30); after that, `quoteExpiresAt`.
2. **Checkout.** The gateway opens a hosted checkout that closes at `quoteExpiresAt`, fitted into
   the gateway's own `expiry` range.
3. **Decision.** The payment is decided by a **lookup**, asking the gateway what happened, whether
   triggered by a notice or by a reconcile run. A paid lookup confirms it; a failed one fails it.
4. **Grant.** Confirmation issues the pack's lots exactly once. A payment grants nothing if its
   amount or currency differs from the quote, or if it was made more than an hour after the quote
   expired: it is failed and logged for an operator to refund.

The hour is judged by when the customer paid (the lookup's `paidAt`), so a payment made on time is
granted however late billing hears of it. If the gateway doesn't report `paidAt`, the time of
confirmation is used.

Payments taken outside any gateway are recorded by staff (provider `manual`) and confirmed at
once, or created and confirmed by product code (`createAccountAccess(catalog).payments`) after it
verifies them itself, for example an app-store receipt.

### References

Billing names each payment by a **reference** of 32 lowercase hex characters, which fits every
provider's reference rules. The gateway's own id for the checkout is kept as `checkoutRef`, and its
id for the money (used for refunds and disputes) as `providerRef`.

### Currencies

Currency codes are ISO 4217, accepted in any case and stored in lower case wherever they enter:
the catalog, pack prices, checkout, manual payments and gateway answers. Amounts are integers in
the currency's minor unit (cents, or whole yen). A gateway changes case at its own edge if its
provider wants upper case.

## Reversals

A **refund** or a lost **chargeback** reverses a payment's credits in proportion to the amount
reversed. Credits still unspent are removed. For credits already spent, the catalog's `reversals`
policy decides:

- `absorb`: the seller writes them off (the default for refunds);
- `debt`: the account owes them, and later credits repay the debt first (the default for
  chargebacks).

With `revokeAccess` (the default), access bought with reversed credits is revoked.

A **dispute** freezes the payment's lots while it is open: they cannot be spent. A won dispute
releases them; a lost one charges back. Each refund and each dispute state is applied once, keyed
by the provider's refund or dispute id.

A **review** is staff's look at a payment, usually after the provider's early fraud warning (the
`fraudWarnings` option). The payment's `review` is `none`, `flagged`, `held` or `released`. A
flagged payment is only marked; a held one also has its lots frozen by a `review` ledger row, like
an open dispute, until staff release it (a `released` row) or refund it, which reverses the frozen
lots without a release first. A warning applies once, and a released payment is not reviewed again.

## Subscriptions

Subscriptions are billed by a `SubscriptionProvider`. Billing decides who may subscribe, to which
plan, whether a trial applies (once per account) and whether a plan change is allowed; the provider
takes the money and reports back. The account's plan is read from `billing-subscriptions` (what
the provider reported) and `billing-paid-periods` (periods an invoice paid for). See
[Subscriptions](subscriptions.md).
