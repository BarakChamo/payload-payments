---
title: "Billing's Stripe setup checks webhook endpoints but never creates them"
author: Barakchamo
date: 2026-12-05
branch: feat/0.4.0
cost: { minutes: 27, tokens: 116305 }
id: l-7eb2cbca
scope: repo
status: active
src: agent
touches:
  - examples/stripe-subscriptions/stripe-sandbox.live.test.ts
  - docs/api.md
  - docs/stripe.md
  - examples/stripe-subscriptions/src/sync.ts
  - src/stripe/catalog.ts
  - src/stripe/catalog.unit.test.ts
  - src/stripe/client.unit.test.ts
  - src/stripe/index.ts
  - src/stripe/portal.integration.test.ts
  - src/stripe/portal.ts
---

## Decided
The setup helpers report and repair a webhook endpoint's events but never create or delete one, because Stripe shows a new endpoint's signing secret only once and storing it belongs to the host, not a catalog sync. Repairs only add events, never remove them, so the sync's never-delete rule holds.
Tests of a held or disputed pack assert `purchased` as 0 while it is frozen and check the real amount after release, because `purchased` sums only spendable lots and frozen lots are not spendable.

## Tried and ruled out
- Having the catalog sync create the endpoint for a URL: ruled out, because the secret would come back from a script run with nowhere safe to keep it, and the host would still have to copy it into its environment.
- Asserting that a partly refunded held pack still shows its remaining credits in `purchased`: it reads 0 until release, otherwise the freeze would let the account spend them.

## Watch out
- Billing's portal configuration is found by its `billing_catalog` metadata, because Stripe cannot filter configurations by metadata server-side: the lookup lists active configurations and matches client-side.
- The fake Stripe cannot prove what the real API requires on create (e.g. whether `business_profile` is needed); the live sandbox suite checks the stored configuration, because only it talks to real Stripe.
In the code: checkStripeWebhook and STRIPE_WEBHOOK_EVENTS in src/stripe/webhooks.ts; syncPortalConfiguration in src/stripe/portal.ts; examples/stripe-subscriptions/stripe-sandbox.live.test.ts.
- The same applies to an open dispute: both freezes drop the payment's lots from the spendable set, so balances in the snapshot and the admin view hide them until release or a won dispute.
In the code: lots are excluded in isOpen in src/lots.ts (payments in state.disputed or state.reviewing); src/plugin/fraud-warnings.integration.test.ts.
