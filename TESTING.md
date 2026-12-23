# Testing

No accounts, containers or long-running services are needed for the default suites:

- **Databases** are throwaway, chosen by `TEST_DB`:
  - `sqlite` (default): a SQLite file in a temp directory;
  - `postgres`: real Postgres binaries from `embedded-postgres`;
  - `mongodb`: a single-node replica set from `mongodb-memory-server`, so transactions run.
- **Payment providers** are deterministic fakes: `testGateway` and `testSubscriptions` from the
  package's own testing entry points, a fake Stripe transport, and `@emulators/stripe`, a local
  Stripe API emulator.

## Layout

Tests sit beside the code they cover, and the file suffix selects the suite:

| Suffix                  | Project    | What it covers                                                                                                                                                                                                                                   |
| ----------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `*.unit.test.ts`        | `unit`     | Pure code: the catalog, allocation, the ledger fold, lots, reversals, money, packs, the gateway contract and helpers, the Stripe gateway over a fake transport, the client.                                                                      |
| `*.integration.test.ts` | `int`      | The plugin booted in Payload on a real database: endpoints, the ledger under concurrency, packs, offers, payments, gateways, reconcile, refunds and disputes, subscriptions and plan changes, collection overrides, Stripe against its emulator. |
| `*.live.test.ts`        | `live`     | Stripe test mode, with a real `sk_test_` key.                                                                                                                                                                                                    |
| `test/e2e/*.e2e.ts`     | Playwright | The dev app in a browser: the admin UI and a purchase from checkout to credits.                                                                                                                                                                  |

Examples under `examples/` carry their own tests with the same suffixes, and run in the same
projects.

## Commands

```bash
npm run test:unit                       # unit
npm run test:int                        # integration, SQLite
TEST_DB=postgres npm run test:int       # integration, Postgres
TEST_DB=mongodb npm run test:int        # integration, MongoDB
npm test                                # unit + integration
npm run test:e2e                        # Playwright against the dev app
npm run test:live                       # Stripe test mode (see below)
npm run check:static                    # format, markdown, unused code, lint, knowledge graph, types
```

Integration files run one at a time (`fileParallelism: false`). Each file boots one Payload
instance on its own throwaway database and removes it afterwards.

The transaction suite (offers and concurrent spends) runs only on databases with transactions
(`postgres` and `mongodb`) and is skipped on SQLite.

## Payload 3

The package supports Payload 3.94+ and Payload 4 from one source tree. `scripts/test-payload3.sh`
copies the repository to `.tmp/matrix-v3`, pins every Payload package to v3
(`PAYLOAD3_VERSION`, default 3.94.2), installs, and runs a suite there:

```bash
scripts/test-payload3.sh typecheck
scripts/test-payload3.sh unit
TEST_DB=postgres scripts/test-payload3.sh int
scripts/test-payload3.sh e2e
scripts/test-payload3.sh all            # typecheck, unit, int on all three databases, and e2e
```

`npm run test:payload3` runs `all`.

## Stripe

The Stripe adapter is tested three ways:

1. **A fake transport** (unit): recorded Stripe answers drive the gateway through
   `describeGatewayContract`, Adaptive Pricing, expired and unpaid sessions, and webhook
   signatures.
2. **The emulator** (integration): `@emulators/stripe` runs a local Stripe API. A pack checkout is
   created against it, and a signed `checkout.session.completed` delivered twice grants the credits
   once, through the lookup. A pack paid on time but settled late is still granted.
3. **Live** (`npm run test:live`): Stripe test mode. Set `STRIPE_SECRET_KEY` to a `sk_test_` key
   in your environment or `.env`; the suite signs its own webhook events, so it needs no webhook
   secret. It lives in `examples/stripe-subscriptions/stripe-sandbox.live.test.ts`, skips itself
   without a key, and refuses any key that is not a test-mode key. It creates test
   customers, prices and Checkout sessions in that account.

Never use a live-mode key, and never commit a key.

## End to end

`npm run test:e2e` starts the dev app (`npm run dev`, SQLite, the test gateway) on a free port and
drives it with Playwright (Chromium). Install the browser once with
`npx playwright install chromium`.

## CI

`.github/workflows/ci.yml` runs the static checks (`npm run check:static`) once; unit and
integration tests on Payload 4 and Payload 3 across SQLite, Postgres and MongoDB, with a typecheck
on Payload 3; the e2e suite on both majors; the live Stripe suite, on branches of this repository;
and the build with `npm pack --dry-run`.

A unit test that needs a browser declares `// @vitest-environment jsdom` on its first line, as
`src/react-mount.unit.test.ts` does.

## Known issue: Payload 3 and MongoDB

On Payload 3 with MongoDB only, a staff ledger adjustment made right after a refused one can fail
with `MongoServerError: Given transaction number N ... does not match any in-progress transactions`,
and the session stays broken for the rest of the file, so retries do not help. The billing code
involved runs its reads and writes strictly in sequence; the same tests pass on Payload 4 with
MongoDB and on Payload 3 with SQLite and Postgres, and a short pause before the next write usually
avoids the error, which points at session reuse in the Payload 3 MongoDB adapter. Until it is
pinned down, the two tests that make that sequence skip themselves when `PAYLOAD_MAJOR=3` (set by
`scripts/test-payload3.sh`) and `TEST_DB=mongodb`. The charged-collection suite
(`charges.integration.test.ts`) hits the same error on most of its writes, which read and write
billing rows inside the host write's transaction, and skips itself on that combination too. Every
other suite, the transaction suite included, runs on that combination.
