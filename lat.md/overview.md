# Overview

payload-payments adds credits, metered usage, credit packs, subscriptions and payments to a Payload
CMS app, with Stripe built in and a small contract for other providers.

The product charges credits for work, sells credit packs for money, and bills plans by subscription.
Every balance change is an append-only [[ledger]] row, accounts and roles stay in the host's own
collections ([[plugin#Accounts and access]]), and payments are decided by asking the provider what
happened rather than trusting a webhook ([[gateways#Decide by lookup]]).

## Entry points

The package ships several entry points so browser and service code never pull in Payload: the model,
client and gateway contract are Payload-free.

- `payload-payments` ([[src/index.ts]]): the catalog and pure billing model —
  [[src/catalog.ts#defineBilling]], [[src/allocate.ts#allocate]], the fold
  [[src/ledger.ts#project]].
- `/http` and `/changes` ([[src/http.ts]], [[src/changes.ts]]): zod wire schemas for every route,
  typed by the catalog.
- `/client` and `/react`: [[src/client.ts#createBillingClient]],
  [[src/service-client.ts#serviceBillingClient]] and [[src/react.ts#createBillingHooks]].
- `/gateway` and `/gateway/testing`: the [[src/gateway/contract.ts#PaymentGateway]] contract,
  [[src/gateway/define.ts#defineGateway]] and the contract suite.
- `/plugin` and `/plugin/testing`: [[src/plugin/plugin.ts#billingPlugin]],
  [[src/plugin/product-access.ts#createAccountAccess]] and a test host.
- `/stripe`: [[src/stripe/index.ts#stripeBilling]] and the catalog sync.
- `/admin`: the account billing tab [[src/admin/index.ts#AccountBillingView]].

The public surface is documented for users in [[docs/README.md]] and [[docs/api.md]]; lat.md records
intent and constraints, not the API reference.

## Architectural boundaries

These rules come from [[CONTRIBUTING.md]] and are visible in the import graph; they keep the core
portable across hosts and providers.

- **The gateway contract is free of Payload and provider SDKs.** [[src/gateway]] imports neither, so
  a provider package depends only on it. A new gateway capability changes the contract,
  [[src/gateway/define.ts#defineGateway]], the contract suite and the test gateway together.
- **The plugin is free of auth libraries and products.** Accounts and permissions arrive only
  through [[src/plugin/ports.ts#BillingAccounts]] and [[src/plugin/ports.ts#BillingAccess]].
- **Pure model, impure adapter.** Allocation, the fold, lots, reversals and money live in `src/*.ts`
  as pure functions; [[src/plugin]] reads the ledger, calls them and writes the result.
- **Explicit failures.** Recoverable failures are `Result` values from `@tenets/result`; impossible
  states are invariants. Error messages are safe to show and never carry keys, signatures or raw
  provider bodies.
- **One source tree for Payload 3.94+ and Payload 4.** Version differences are absorbed in small
  shims such as [[src/plugin/authorship.ts#withoutAuthorship]] and the structural Local API view in
  [[src/plugin/writes.ts#writesOf]].

## Runtime context

The plugin stores its resolved configuration on `payload.config.custom` under
[[src/plugin/ports.ts#CONTEXT_KEY]], so standalone functions find the catalog, accounts, access and
slugs from a `Payload` instance.

Server helpers such as [[src/plugin/ports.ts#catalogOf]], [[src/plugin/ports.ts#accountsOf]] and
[[src/plugin/ports.ts#slugsOf]] read it back. Because collection slugs are the host's choice,
billing code always reads installed slugs rather than defaults
([[src/plugin/slugs.ts#DEFAULT_SLUGS]]).
