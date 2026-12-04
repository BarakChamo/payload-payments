---
title: "Preview deployments and their Neon branches are cleaned up by Vercel retention, not by CI"
author: Barakchamo
date: 2026-12-04
branch: fix/customer-idempotency
cost: { minutes: 66, tokens: 314565 }
id: l-5cdab6f8
scope: repo
status: active
src: agent
touches:
  - src/plugin/test-db.ts
  - src/plugin/test-boot.ts
  - test/e2e/billing.e2e.ts
  - eslint.config.js
  - src/plugin/write-conflicts.ts
  - src/plugin/write-conflicts.unit.test.ts
---

## Decided
The owner wants preview cleanup to be automatic rather than run from our CI. On Vercel, merging a PR or deleting a branch deletes no deployments; only Deployment Retention does. The Marketplace Neon integration deletes a preview's Neon branch as soon as the last Vercel deployment for that Git branch is deleted. So the project's retention for previews (pre-production) is set to 1 day, which makes both clean up with no workflow.

## Tried and ruled out
A GitHub Actions workflow that deletes previews of deleted branches through the Vercel API. It works, but it needs a Vercel token secret, and the owner rejected owning cleanup in CI.

## Watch out
- Cleanup happens eventually, not at merge. Vercel deletes within about 48h of expiry.
- On Pro, Vercel always keeps the last 10 deployments created, the last 20 ready non-production deployments, and the latest preview of an open PR, along with their Neon branches.
- `vercel env pull` returns short placeholders for sensitive variables, not their values. Don't treat a pulled sensitive value as the real one.

In the code:
- Retention is set with PATCH https://api.vercel.com/v9/projects/<project>/deployment-expiration?teamId=<team>, body {"expiration":"1d","expirationCanceled":"1w","expirationErrored":"1w","expirationProduction":"1m"}. This endpoint is the one Vercel's Terraform provider uses; it isn't in the public REST reference.
- .github/workflows/preview-cleanup.yml and .github/scripts/cleanup-previews.sh are now redundant.
