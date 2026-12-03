# Credits and meters

A Payload app that sells credit packs and spends credits on metered work. The host keeps its own
users and accounts, and billing reaches them through the two ports the host implements.

## What it shows

- **A catalog.** Personal accounts on a free plan that includes 10 credits a period, two meters
  (`api_call` at 1 credit, `export` at 5), and two credit packs owned by code.
- **The host's own accounts port.** `BillingAccounts` implemented over Payload's email and
  password auth, with one personal account per user, created on first use and safe under races.
  It does not use billing's testing kit.
- **Access by role.** `roleAccess` over the users' `role` field: staff read and adjust, admins also
  run the catalog and payments, and the service account debits.
- **Buying a pack.** A gateway's signed notice settles the payment, and billing grants the credits
  only after its own lookup at the gateway finds it paid. The test uses `testGateway()`;
  `payload.config.ts` swaps in Stripe.
- **Spending credits.** Debits are made through `createBillingClient`, as a service would make
  them:
  - a reservation holds credits, and releasing it returns them;
  - a retried request with the same key charges once;
  - a debit the balance cannot cover is refused with `INSUFFICIENT_CREDITS`.

## Files

| File                                    | What to read it for                                       |
| --------------------------------------- | --------------------------------------------------------- |
| `src/catalog.ts`                        | `defineBilling`: plans, meters and code-owned packs       |
| `src/collections.ts`                    | The host's users and accounts                             |
| `src/accounts.ts`                       | The `BillingAccounts` port and `roleAccess`               |
| `src/config.ts`                         | `billingPlugin` installed into a config factory           |
| `src/payload.config.ts`                 | The same app on Postgres with Stripe selling packs        |
| `credits-and-meters.integration.test.ts` | The flows above, end to end over HTTP                     |

## Run it

```sh
npx vitest run --project int examples/credits-and-meters
TEST_DB=postgres npx vitest run --project int examples/credits-and-meters
TEST_DB=mongodb npx vitest run --project int examples/credits-and-meters
```

`TEST_DB` picks the database: SQLite by default, or a throwaway Postgres or MongoDB. Neither needs
Docker.

## In your app

The service that does metered work holds a user with the `service` role. It debits with a key that
names the work, so a retry is charged once:

```ts
const billing = createBillingClient(catalog, serviceFetch, { base: 'https://app.example/api/billing' })
const held = await billing.debit({ userId, accountId, key: `export:${jobId}`, meter: 'export', quantity: 1, reserve: true })
// ...the export fails:
if (held.ok && held.value.reservation) await billing.release(held.value.reservation)
```
