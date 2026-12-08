# Testing

Tests sit beside the code they cover and the file suffix picks the suite; no accounts, containers or
long-running services are needed for the default suites. Key test intent is specified in [[tests]].

The full guide is [[TESTING.md]]. Unit tests (`*.unit.test.ts`) cover pure modules, integration
tests (`*.integration.test.ts`) boot the plugin in Payload on a throwaway database chosen by
`TEST_DB` (SQLite, embedded Postgres or an in-memory MongoDB replica set), `*.live.test.ts` hits
Stripe test mode, and Playwright drives the dev app ([[test/e2e/billing.e2e.ts]]). Examples carry
their own tests in the same projects.

## Matrix

CI runs unit and integration suites on Payload 4 and Payload 3 across all three databases. The
transaction suite needs Postgres or MongoDB, and the Payload 3 MongoDB adapter has its own known
failure ([[testing#Known gaps]]).

[[scripts/test-payload3.sh]] copies the repo and pins Payload 3 to run the same suites. Integration
files run one at a time, each on its own database.

## Stripe

The Stripe adapter is tested three ways: a fake transport in unit tests, a local Stripe emulator in
integration tests, and Stripe test mode in the live suite.

The live suite ([[examples/stripe-subscriptions/stripe-sandbox.live.test.ts]]) runs only with an
`sk_test_` key and skips otherwise. Per a teammate's learning, the fake cannot prove what the real
API requires on create, so stored configuration is checked live.

## Known gaps

On Payload 3 with MongoDB, a staff adjustment right after a refused one can break the session's
transaction; the affected tests and the charged-collection suite skip on that combination.

The cause appears to be session reuse in the Payload 3 MongoDB adapter, but it is not pinned down
([[TESTING.md]]).
