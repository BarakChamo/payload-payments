# Subscriptions

Plans are billed by one subscription provider: billing decides everything that is not money, and the
provider takes the money and reports back through billing's record functions.

Without a provider every account is on the catalog's free plan. The effective plan comes from what
the provider reported: paid coverage in `billing-paid-periods` or a current trial in
`billing-subscriptions`, read by [[src/plugin/subscription.ts#planOf]];
[[src/plugin/product-access.ts#createAccountAccess]] layers access grants on top.

## Division of responsibility

Billing owns eligibility and policy; the provider owns checkout, portal, pricing and applying
changes, and billing overage.

Billing checks that the caller can manage the account, the plan is offered to the account type and
not invite-only, there is no live subscription
([[src/plugin/subscription-records.ts#LIVE_STATUSES]]), a trial is due (once per account at any
provider, [[src/plugin/subscription-records.ts#hadTrial]]), the transition is allowed, and how many
credits an upgrade adds for the rest of the period.

## Provider contract

[[src/plugin/subscription-provider.ts#SubscriptionProvider]] requires `startCheckout` and optionally
offers a portal, plan changes, usage reporting, notice handling and account renames.

A provider writes billing state only through exported functions:
[[src/plugin/subscription-records.ts#recordSubscription]] (latest report wins, keyed by provider and
reference), [[src/plugin/paid-periods.ts#recordPaidPeriod]] (once per key, granting the period's
access and credits), and the customer helpers in [[src/plugin/customers.ts]]. The test provider is
[[src/plugin/testing/subscriptions.ts]].

## Plan-change quotes

A plan change is preview, confirm and optional undo; the preview returns a signed token sealing
exactly what was priced, so confirmation never applies a stale price.

[[src/plugin/plan-changes.ts#planChanges]] resolves the change kind and timing and asks the
provider's [[src/plugin/subscription-provider.ts#PlanChanges]] to price it.
[[src/plugin/quote.ts#seal]] signs the account, plan, provider `binding` (such as current price and
period end) and amount due with a key derived from the Payload secret
([[src/plugin/quote.ts#quoteSecret]]); [[src/plugin/quote.ts#unseal]] rejects tampered tokens and
those past [[src/plugin/quote.ts#quoteExpiry]] (ten minutes).

On confirm, billing first re-checks that the subscription, account and provider still match and the
change is still allowed; then the provider refuses `apply` when the subscription no longer matches
`binding`. Either refusal throws [[src/plugin/quote.ts#ChangeUnavailableError]], which the route
answers as 409 `CHANGE_UNAVAILABLE`.

## Transitions

The catalog's `transitions` set the timing of each plan pair: `immediate`, `renewal` or `blocked`.

[[src/transitions.ts#planTransition]] decides it. Without an entry, upgrades and switches (by
monthly price) apply now, and downgrades and cancellations (to the free plan) apply at renewal.
Checkout always applies immediately, and cancelling keeps the paid period.

## Overage

A meter with `overage` bills usage credits cannot cover instead of refusing it, but only on
`POST <base>/debit`, for a debit that is not a reservation, when the account's live subscription is
with a provider that has `reportUsage`.

Server-side charges ([[src/plugin/product-access.ts#createAccountAccess]]), billed jobs and charged
collections never bill overage: they pass `overageBilling: false` and are refused when credits run
out. Billing records the overage on the ledger row first and calls `reportUsage` once per debit key;
a reporting failure is logged and the ledger keeps the overage (see
[[ledger#Lots and spending order]]).