---
lat:
  require-code-mention: true
---

# Tests

Specifications of the key tests: the behaviors that, if broken, would corrupt balances, grant unpaid
credits or charge twice. Suite layout is in [[testing]].

Each leaf section is tied to exactly one test by an `@lat:` comment beside it.

## Ledger fold

Unit tests of the pure fold in [[src/ledger.ts#applyEntry]] and [[src/lots.ts#spendableLots]], which
every balance depends on ([[ledger#Balance fold and snapshots]]).

### Lot spend order

Spendable lots come in credit-type priority order (bonus before paid), then soonest expiry first, so
the spending order in [[ledger#Lots and spending order]] holds.

### Out-of-sequence rows refused

Applying a row whose sequence is not the next one is refused, so a fold can never skip or reorder
rows.

### Debt repaid first

New credits settle outstanding debt from a `debt` reversal before they become spendable
([[commerce#Reversals]]).

### Release returns credits to their lots

A released reservation returns its credits to the exact lots it drew from and stops holding them, so
expiry and priority survive a release.

## Allocation

Unit tests of [[src/allocate.ts#allocate]] and [[src/allocate.ts#allocateCredits]], which decide how
one debit is paid.

### Meter allowance before period credits

A meter debit spends the meter's own period allowance before the plan's period credits.

### Lots after period credits

Once period credits run out, lots are drawn in the order given by the spend order.

### Overage billed only when allowed

A meter with overage bills what credits cannot cover instead of refusing, when the account can be
billed ([[subscriptions#Overage]]).

### Shortfall reports required and available

A product-priced cost the account cannot cover is refused with the credits required and available,
which `INSUFFICIENT_CREDITS` carries to callers.

## Concurrency

Integration tests on transactional databases (Postgres, MongoDB) that prove the sequence and
transaction guarantees in [[ledger#Sequence and concurrency]]; skipped on SQLite.

### Offer is all or nothing

When the access-grant write fails, neither the offer's credit spend nor the grant remains
([[commerce#Offers and access grants]]).

### Concurrent spends serialize

Concurrent spends on one account serialize on the account sequence, so they never draw the same
credits.

### Capture inside a host transaction fails rather than commits alone

When a concurrent spend takes the capture's sequence inside a host write, the capture fails and the
host transaction rolls back with it ([[ledger#Reservations]]).

## Payment decisions

Integration tests of the flow in [[gateways#Decide by lookup]]: only the provider's lookup decides a
payment, and each decision grants at most once.

### Unpaid notice grants nothing

A notice for a checkout the lookup reports unpaid grants no credits, whatever the notice claims.

### Down lookup is retried and grants once

When the lookup is unavailable the route answers so the provider redelivers, and the redelivery
grants once.

### Forged notice changes nothing

A notice with a bad signature is refused and writes nothing.

### Late payment grants nothing

A payment confirmed long after its quote closed grants nothing
([[src/plugin/payments.ts#lateAfter]]).

### Unrelated notice goes to the subscription provider

A notice the gateway does not recognise as a payment is acknowledged and handed to the subscription
provider with the same name.

## Reversals

Integration tests of [[commerce#Reversals]]: refunds and disputes reverse credits proportionally and
once.

### Full refund removes an unspent pack once

A full staff refund of an unspent pack removes its credits, and repeating it removes nothing more.

### Partial refund absorbs spent credits

A partial refund reverses its share of the pack and absorbs credits already spent, under the default
refund policy.

### Dispute freezes, releases or charges back

A disputed pack is frozen, released when the dispute is won, and charged back into debt when it is
lost.

### Refund revokes bought access

Access bought with refunded credits is revoked.

## Fraud reviews

Integration tests of [[commerce#Reversals#Reviews]] under the `fraudWarnings` option.

### Held pack frozen until release

Under `hold`, a fraud warning freezes the pack's credits until staff release the review.

### Warning applied once and never reopened

A replayed warning applies once, and a payment staff already released is not put under review again.

### Refund reverses a held payment directly

Refunding a held payment reverses its frozen lots without releasing the review first.

## Reservations

Integration tests of [[ledger#Reservations]]: each hold ends exactly once.

### Capture once and replay

Capturing a reservation keeps its cost once; a repeated capture replays the first result.

### Partial capture returns the rest

A partial capture keeps only the units named and returns the rest of the hold.

### Failure policy applied on failure

Failing a reservation keeps what its failure policy says.

### Different ending refused

Once a reservation has ended, a different ending is refused.

## Charged collections

Integration tests of [[plugin#Charged collections]]: writes and charges commit together, and
reservations cannot be misused.

### Reservation for another key refused

A write naming a reservation made for a different key is refused and the reservation stays held.

### Debit charged once per key

A debit-mode write charges the session payer, and a repeated key charges once.

### Unpayable write stores nothing

A write the payer cannot pay for is refused and nothing is stored.

## Plan changes

Integration tests of [[subscriptions#Plan-change quotes]] and [[subscriptions#Transitions]].

### Downgrade scheduled at renewal

A downgrade is scheduled for renewal, shown as pending, can be undone, and applies when the period
renews.

### Tampered quote refused

Confirming with a tampered quote token is refused, so a client cannot change what was priced.
