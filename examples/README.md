# Examples

Each example is a small Payload app or adapter built only on the package's public entry points
(`payload-payments`, `/plugin`, `/gateway`, `/stripe`, `/client` and the testing kits). Each one
has a README, its source in `src/` (with a `payload.config.ts` for a deployment where that makes
sense), and tests that run it end to end.

| Example                                         | Shows                                                                                    |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`credits-and-meters`](credits-and-meters/)     | Packs, meters, reservations and the client, over the host's own users and accounts       |
| [`custom-gateway`](custom-gateway/)             | Writing a payment gateway for any provider, and proving it with the contract suite      |
| [`stripe-subscriptions`](stripe-subscriptions/) | Stripe for card packs and subscriptions, against an emulator and a sandbox              |
| [`accounts-and-access`](accounts-and-access/)   | Organizations as accounts, capability-by-capability access, custom slugs and overrides  |

## Running them

The examples run in the repository's test projects:

```sh
npx vitest run --project unit examples   # the gateway contract suite
npx vitest run --project int examples    # every example, booted on TEST_DB (sqlite by default)
TEST_DB=postgres npx vitest run --project int examples
TEST_DB=mongodb npx vitest run --project int examples
npx vitest run --project live examples   # the Stripe sandbox; skips without STRIPE_SECRET_KEY=sk_test_...
```

`test-support.ts` holds the test-only helpers the suites share:

- booting an example on the selected throwaway database;
- closing it;
- a `fetch` answered by the booted app's routes.

No example's own code imports it.
