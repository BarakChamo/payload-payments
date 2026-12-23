---
title: "Late Stripe payments are refused because the payment time is missing, and refunding refused payments needs its own tracking"
author: Barakchamo
date: 2026-12-23
branch: main
cost: { minutes: 4, tokens: 148618 }
id: l-29c5451c
scope: repo
status: active
src: agent
touches:
  - src/stripe/payments.ts
  - src/plugin/payments.ts
  - src/plugin/gateways.ts
  - src/plugin/payment-reversals.ts
  - src/plugin/commerce-endpoints.ts
  - src/admin/index.ts
---

## Decided
Nothing is approved yet; this is what a review of issues 31, 38 and 39 found and recommends.
- Report when the customer paid from the Stripe charge first, because without it billing uses the time of settling and refuses on-time payments after an outage. A scratch-copy probe of this confirmed the payment and granted its credits, against a fake Stripe only.
- Test the payment time in the Stripe adapter's own tests, not the shared gateway contract suite, because that suite is public and the field is optional, so requiring it could fail other people's gateways.

## Tried and ruled out
- Allowing refunds of refused payments by only relaxing the confirmed-status check: ruled out from reading the code, because the refunded total is summed from credit reversals, and a refused payment has none.

## Watch out
- A Stripe charge's created time appears to be when a delayed debit started, not when it cleared, because charges can be pending. Check it in Stripe test mode before relying on it.
- A base-path test must pass Payload's endpoint handler the prefixed path while the request URL stays unprefixed, otherwise it answers 404: the matcher reads the base path too.
- Release button addresses are component props, so static markup does not show them; a test must inspect the element tree.
In the code: outcomeOf in src/stripe/payments.ts; confirm in src/plugin/payments.ts; settle in src/plugin/gateways.ts; refundedTotal in src/plugin/payment-reversals.ts; noticeUrl in src/plugin/commerce-endpoints.ts; src/admin/index.ts; NEXT_BASE_PATH; handleEndpoints; formatAdminURL.
