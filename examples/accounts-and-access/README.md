# Accounts and access

Billing makes no assumptions about how a host models accounts, roles or names. In this example,
organizations are the billing accounts, staff roles decide each billing capability, and billing's
collections and routes are installed under names the host chose.

## What it shows

- **Organizations as accounts.** The host's `organizations` and `organization-members`
  collections implement `BillingAccounts`, and owners may buy for their organization. The catalog
  bills `team` accounts only, so billing never asks for a personal account.
- **Access, capability by capability.** `BillingAccess` is written without `roleAccess`:
  - support reads billing records but changes nothing;
  - finance adjusts credits and takes payments;
  - admins run the catalog;
  - only the service account records usage.
- **The host's names.** Billing's collections are installed under the host's slugs (below), and the
  plugin enforces two rules:
  - An `overrides` function adds an internal note to payments and moves them to a Finance group.
    Billing's code follows the slugs. An override may add fields, hooks or admin settings, but the
    plugin refuses one that drops a billing field or changes the slug.
  - The routes are served under `/api/money` instead of `/api/billing`, and the rest of billing's
    admin sits in a "Money" group.
- **Tests that prove it:**
  - an organization's members see it, and an outsider neither sees it nor can buy for it;
  - support may read the ledger and a customer may not;
  - finance can adjust credits and support cannot.

The host's slugs:

| Collection | Slug              |
| ---------- | ----------------- |
| Ledger     | `credit-ledger`   |
| Balances   | `credit-balances` |
| Payments   | `payment-records` |
| Packs      | `packs`           |

## Files

| File                                      | What to read it for                                       |
| ----------------------------------------- | --------------------------------------------------------- |
| `src/collections.ts`                      | Users with staff roles, organizations and memberships     |
| `src/ports.ts`                            | `BillingAccounts` over organizations, and `BillingAccess` |
| `src/config.ts`                           | Slugs, overrides, base path and admin group               |
| `src/payload.config.ts`                   | The same app on MongoDB                                   |
| `accounts-and-access.integration.test.ts` | Who sees and who changes an organization's billing        |

## Run it

```sh
npx vitest run --project int examples/accounts-and-access
TEST_DB=mongodb npx vitest run --project int examples/accounts-and-access
```
