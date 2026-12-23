# Contributing

Bug reports, docs fixes and pull requests are welcome. For a larger feature, open an issue first so
we can agree on the shape before you build it.

## Setup

You need Node 22.23+, 24.22+ or 26.13+, and [Bun](https://bun.sh) for installs (the lockfile is
`bun.lock`). Everything else runs on Node.

```bash
bun install
npm run dev          # a Payload admin with the plugin and a test payment gateway
```

Use Bun only to install dependencies (`bun install`, `bun add`); run everything else with Node and
the npm scripts.

You don't need a Stripe account, Docker or a database server. The dev app and the tests use
SQLite, an embedded Postgres, an in-memory MongoDB, a deterministic test gateway and a local Stripe
emulator. See [TESTING.md](TESTING.md).

## Before you open a pull request

```bash
npm run format                       # oxfmt; `npm run lint:fix` and `npm run lint:md:fix` fix the rest
npm run check                        # format, markdown, unused code, lint, knowledge graph, types, unit and int tests, build
npm run test:int                     # TEST_DB=postgres or TEST_DB=mongodb to try other databases
npm run build && npm pack --dry-run  # if you changed exports, dependencies or imports
npm run test:e2e                     # if you changed anything the dev app shows
npm run test:payload3                # if you touched anything version-sensitive
```

`npm run check:static` runs only the fast checks: oxfmt, rumdl, knip, oxlint, `lat check` and TypeScript.

CI runs the unit and integration tests on Payload 3 and 4 across SQLite, Postgres and MongoDB, the
e2e suite on both majors, and the static checks and build once. Every check must pass before a pull
request can merge.

The live Stripe suite (`npm run test:live`) needs a Stripe test-mode key. Contributors don't need
to run it: CI runs it for branches of this repository.

## Guidelines

- **Support both Payload versions.** Code that differs between Payload 3 and 4 must type-check and
  pass on both; `scripts/test-payload3.sh` runs the suites on Payload 3.
- **Add tests with every change, beside the code.** Unit tests (`*.unit.test.ts`) cover pure
  modules; integration tests (`*.integration.test.ts`) cover anything that touches Payload; e2e
  tests cover the dev app in a browser. Describe behavior, not implementation.
- **Keep the gateway contract free of Payload.** `src/gateway` imports no Payload code and no
  provider SDK. A new gateway capability changes the contract, `defineGateway`, the contract suite
  and `testGateway` together.
- **Keep the plugin free of auth libraries and products.** Accounts and permissions come only
  through `BillingAccounts` and `BillingAccess`.
- **State failures explicitly.** Recoverable failures are `Result` values (`@tenets/result`);
  impossible states are invariants (`@tenets/invariant`). Error messages are safe to show and never
  carry keys, signatures or raw provider bodies.
- **Update the docs.** New options and exports go in the README and `docs/`, and user-visible
  changes get a line in [CHANGELOG.md](CHANGELOG.md).
- **Keep the knowledge graph current.** `lat.md/` records what billing does and why, linked to the
  code. When you change behavior it describes, update it in the same pull request.
  `npm run lint:lat` (part of `npm run check`) validates it, and fails when a test listed in
  `lat.md/tests.md` loses the `// @lat:` comment above it. The formatter and markdown lint skip
  `lat.md/`. Optional: `npm i -g lat.md` for `lat search`, and for the Claude Code hooks this repo
  configures, which call `lat` on every prompt.

## Merging

`main` requires every CI check to pass and the branch to be up to date with `main`. The
maintainer's pull requests merge automatically once that holds; others are reviewed and merged by
hand. When `main` moves under an open pull request, update its branch to merge it.
Merged branches are deleted by a daily workflow.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
