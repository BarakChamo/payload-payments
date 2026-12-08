---
title: "The lat knowledge graph is checked by lat itself in CI, not by the markdown lint or formatter"
author: Barakchamo
date: 2026-12-08
branch: chore/lat-verify-enforce
cost: { minutes: 47, tokens: 293893 }
id: l-0772fd4f
scope: repo
status: active
src: agent
touches:
  - ".vscode/mcp.json"
  - ".config/rumdl.toml"
  - lat.md/catalog.md
  - lat.md/commerce.md
  - lat.md/gateways.md
  - lat.md/lat.md
  - lat.md/ledger.md
  - lat.md/overview.md
  - lat.md/plugin.md
  - lat.md/stripe.md
---

## Decided
`lat check` runs in `npm run check:static` (so in CI's Quality job) through a pinned `npx --yes lat.md@<version> check`, not as a devDependency, because the lat.md package pulls in an embedding model, a database and an HTTP server that every install would download. lat.md/ is excluded from oxfmt and rumdl: lat validates its own files, and lat's output (long lines, a root index without a heading) failed those tools twice in CI.
Every leaf section of lat.md/tests.md needs exactly one `// @lat: [[tests#...]]` comment above its test, so `lat check` fails CI when a key test loses its tag or a spec has no test.

## Tried and ruled out
- Wrapping lat.md/ at 100 columns and exempting the root index from MD041 to satisfy rumdl: worked, but any later lat write could break CI again.

## Watch out
- Overage is billed only through `POST /debit` for non-reserved debits; createAccountAccess, billed jobs and charged collections pass `overageBilling: false` and are refused when credits run out. docs/ does not say this.
- Bump the lat version in package.json's `lint:lat` script when upgrading the global `lat`, so CI and local checks agree.
In the code: package.json scripts lint:lat and check:static; oxfmt.config.ts ignorePatterns; .config/rumdl.toml exclude; src/plugin/ledger.ts tryDebit canBillOverage.
