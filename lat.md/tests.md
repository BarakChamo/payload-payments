---
lat:
  require-code-mention: true
---

# Tests

Specifications of the key tests: behaviors that, if broken, would corrupt balances, grant unpaid
credits or charge twice, plus the gateway contract and the end-to-end flows. Suite layout is in
[[testing]].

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

### Release returns credits to their lot

A released reservation, written without draws, returns its credits to the lot it drew from, stops
holding them, and undoes the day's metered usage.

## Allocation

Unit tests of [[src/allocate.ts#allocate]] and [[src/allocate.ts#allocateCredits]], which decide how
one debit is paid.

### Meter allowance before period credits

A meter debit spends the meter's own period allowance before the plan's period credits.

### Lots after period credits

Once period credits run out, lots are drawn in the order given by the spend order.

### Overage billed past credits

A meter with overage bills the units its period credits cannot cover instead of refusing the debit.

### Overage refused when unbillable

An overage meter refuses the debit when the account cannot be billed, so overage never accrues
without someone to charge.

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

### Capture inside a host transaction never commits alone

When a concurrent spend takes a capture's ledger position, a capture inside a host transaction
throws instead of committing on its own, so rolling back the host leaves neither the capture nor the
host's write ([[ledger#Reservations]]).

## Payment decisions

Integration tests of the flow in [[gateways#Decide by lookup]]: only the provider's lookup decides a
payment, and each decision grants at most once.

### Unpaid notice grants nothing

A notice for a checkout the lookup reports unpaid grants no credits, whatever the notice claims.

### Down lookup is retried and grants once

When the lookup is unavailable the route answers so the provider redelivers, and the redelivery
grants once.

### Forged notice grants nothing

A notice with a bad signature is refused with 400 and grants no credits, even for a checkout that
was paid.

### Late payment grants nothing

A payment confirmed long after its quote closed grants nothing
([[src/plugin/payments.ts#lateAfter]]).

### Unrelated notice goes to the subscription provider

A notice the gateway does not recognise as a payment is acknowledged and handed to the subscription
provider with the same name.

### Different charge grants nothing

When the provider reports a smaller charge than the quote, the notice is acknowledged, no credits
are granted and the payment is closed for an operator.

### Wrong provider grants nothing

A payment recorded for one provider and confirmed by another is refused as a mismatch, and no
credits arrive.

### Concurrent duplicate payment grants once

The same staff-recorded payment sent twice at once (a double-click) succeeds both times with one
reference, and the pack is granted once.

### Payment key reused elsewhere refused

A staff payment key already used for one account is refused for another account or another pack, and
grants nothing.

### Cross-site staff request refused

Requests carrying a staff or service session's cookies from another site are refused, both when
recording a payment and when debiting, and the account holds nothing ([[plugin#Origin checks]]).

## Reversals

Integration tests of [[commerce#Reversals]]: refunds and disputes reverse credits proportionally and
once.

### Full refund removes an unspent pack once

A full staff refund of an unspent pack removes its credits, and repeating it removes nothing more.

### Partial refunds absorb spent credits

Partial refunds that add up to the whole payment remove the unspent credits and write off the spent
ones without creating debt, under the default `absorb` policy.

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

### Another account's reservation not found

Capturing a reservation from another account answers not found, and the reservation stays held.

## Charged collections

Integration tests of [[plugin#Charged collections]]: writes and charges commit together, and
reservations cannot be misused. Skipped on Payload 3 with MongoDB, whose adapter breaks the session
on these writes ([[testing#Known gaps]]).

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

## Host paths

Integration tests that billing's own addresses follow where the host mounts Payload
([[plugin#Host paths]]).

### Billing tab addresses follow the host

The tab's links and both release buttons follow the admin route, API route and Next.js base path,
including an admin route of `/`, and are unchanged on a default host.

### Notice address follows the base path

A credit-pack checkout gives the gateway a notice address under the Next.js base path, although the
request's URL arrives without it.

## Stripe

Integration tests of the Stripe adapter against the local Stripe emulator ([[stripe]]).

### Unsigned Stripe event refused

An event without a valid Stripe signature is refused by the webhook ([[stripe#Shared webhook]]).

### Stripe event decided by lookup

An event claiming a session paid, while Stripe still holds the session open, is acknowledged and
grants nothing ([[gateways#Decide by lookup]]).

### Payment made on time and settled late

A pack paid before its quote closed but settled hours later is granted once across reconcile and the
retried event, because the charge's time decides, not the time of settling.

### Delayed debit clears after billing failed it

A debit started on time that billing failed while it was clearing is confirmed and granted when its
success event arrives.

### Paid session without its charge

A paid session whose intent comes without its charge answers 503 for redelivery and stays pending,
rather than being judged by the current time.

### Stripe refund reversed once

A partial refund delivered as created, updated and redelivered events removes its credits once and
records the refunded amount on the payment.

### Paid invoice lines recorded once

Through a failed invoice and replayed paid ones, the open invoice grants nothing and each paid line
is recorded once, granting the upgraded plan and its prorated credits.

## Gateway contract

Every payment gateway is run through
[[src/gateway/testing/contract-suite.ts#describeGatewayContract]] ([[gateways#Contract suite]]),
which checks the eight promises billing relies on.

The suite checks that a gateway opens checkouts on `https:` pages with a checkout id it can look up,
refuses a malformed request and a currency it does not charge before calling the provider, reports
open, paid and failed payments about the payment asked, reports a paid payment's real charge in
lower case with the provider's id for the money, verifies a genuine notice and names its payment,
refuses a forged signature, and recognises a notice about something else. The suite ships in
`payload-payments/gateway/testing`, so it carries no tags; each gateway that runs it does.

### Test gateway meets the contract

The deterministic [[src/gateway/testing/test-gateway.ts#testGateway]] passes the suite, so the
reference implementation that other tests and hosts rely on keeps the contract.

### Stripe gateway meets the contract

[[src/stripe/payments.ts#stripePaymentGateway]] passes the suite over a fake Stripe transport, so
the built-in gateway keeps the contract without a Stripe account.

### Example gateway meets the contract

The custom gateway example ([[examples/custom-gateway]]) passes the suite, so the walkthrough in
[[docs/gateways.md]] stays a working gateway.

## End to end

Playwright tests that drive the dev app in a browser ([[test/e2e/billing.e2e.ts]]), on SQLite with
the test gateway, covering what only the assembled app shows.

### Admin lists collections and seeded packs

Billing's collections appear in the admin, and the seeded credit packs are listed with their
credits.

### Purchase confirmed by the gateway notice

A customer starts a pack checkout, gets a 32-hex payment reference, pays, and the gateway's notice
confirms it: the account gains the pack's credits and the payment shows as confirmed in the admin.

### Staff adjustment through the admin form

Staff create a credit adjustment in the ledger collection's admin form, and the account's purchased
credits rise by that amount.

### Customer cannot read the ledger

A signed-in customer reading the ledger collection over the REST API is refused with 403.

### Forged notice refused end to end

A notice with a forged signature is refused with 400 and grants no credits.

### Reconcile needs the scheduler's secret

The reconcile route refuses a request without the scheduler's secret with 401, and runs with it,
reporting what it checked and no errors.

### Staff see the account billing tab

Staff opening an account in the admin see its billing tab, with balances, held reservations and a
link to the full ledger.

