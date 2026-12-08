# Catalog

The catalog, built by [[src/catalog.ts#defineBilling]], declares everything billing sells and
charges for, and types every meter, plan, limit and feature argument by its own keys.

It is validated when it loads, so a misspelled key fails at compile time in the client, the hooks
and [[src/plugin/product-access.ts#createAccountAccess]], and a malformed catalog fails at boot.
Input types live in [[src/catalog-types.ts]].

## Parts

Each part of the catalog maps to one concept that the rest of the system reads.

- **Meters**: metered actions with a unit and a credit cost per unit, optional daily limits,
  reservation terms and `overage` billing ([[subscriptions#Overage]]).
- **Plans**: per-period grants (credits, or meter units used before credits), `limits` the host
  enforces, `features`, a price, an optional trial, and which [[src/catalog-types.ts#ACCOUNT_TYPES]]
  may hold them ([[src/catalog.ts#planAccounts]]).
- **Credit types**: kinds of credits with a spending `priority` and optional expiry; the default is
  [[src/credits.ts#DEFAULT_CREDIT_TYPE]].
- **Credit packs**: credits sold for money ([[commerce#Credit packs]]).
- **Offers**: plan access for a number of days, sold for credits
  ([[commerce#Offers and access grants]]).
- **Transitions** and **reversals**: policies for plan changes ([[subscriptions#Transitions]]) and
  refunds ([[commerce#Reversals]]).

## Catalog id

The catalog `id` namespaces provider-side objects, so several apps can share one Stripe account
without colliding.

Stripe lookup keys, meter event names and the portal configuration tag all derive from it
([[src/stripe/catalog.ts#planLookupKey]], [[stripe#Catalog sync]]).

## Public catalog

[[src/public-catalog.ts#publicCatalog]] strips the catalog to what a browser may see, served by
`GET <base>/catalog` with the packs currently on sale.
