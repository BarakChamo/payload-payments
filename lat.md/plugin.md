# Plugin

[[src/plugin/plugin.ts#billingPlugin]] installs billing into a Payload config: collections,
endpoints and a boot step, while keeping the host's own collections, endpoints, `onInit` and
`custom` settings.

Server code charges through [[src/plugin/product-access.ts#createAccountAccess]], which wraps
debits, reservations, reads, grants, payments and job queueing for one catalog. Every option is
documented in [[docs/configuration.md]].

## Accounts and access

Billing never creates users or accounts: the host implements two small interfaces, so any auth setup
and any account model (users, teams, organizations) works.

- [[src/plugin/ports.ts#BillingAccounts]] says where accounts live, who belongs to them and who is
  calling. `personalFor` is called whenever a personal account is needed, so the host must create it
  lazily and safely under races.
- [[src/plugin/ports.ts#BillingAccess]] names a rule per capability (`read`, `adjust`, `catalog`,
  `payments`, `usage`); [[src/plugin/ports.ts#roleAccess]] builds the common staff/admin/service
  split.

A request's payer is the account the caller selected, or their personal account
([[src/plugin/accounts.ts#resolvePayer]]). Managing an account (buying packs and offers, changing
plans) needs a membership with `canManage` ([[src/plugin/accounts.ts#canManage]]), checked through
`BillingAccounts`, not `BillingAccess`. The accounts example ([[examples/accounts-and-access]])
implements both over plain collections.

## Origin checks

Browser purchase and subscription routes must carry an `Origin` from the configured `hosts` over
`https:` (plain `http:` only for localhost), and the checkout returns the buyer there.

[[src/plugin/endpoint-support.ts#allowedOrigin]] enforces it. Staff and service routes apply the
same check to requests that carry cookies and no `Authorization` header
([[src/plugin/endpoint-support.ts#privilegedRefusal]]), because that is what a cross-site form would
send with a signed-in staff session; header-authenticated services are unaffected.

## Host paths

Addresses billing hands out are built with Payload's `formatAdminURL` from the config's routes and
`NEXT_BASE_PATH`, which `withPayload` sets, never from the request's URL.

Next.js strips its base path from a route handler's URL and does not add it to plain anchors, so the
billing tab ([[src/admin/index.ts#AccountBillingView]]) asks for it, and
[[src/plugin/ports.ts#billingUrl]] adds it to release routes and the notice address a checkout gives
its gateway.

## Collections

Billing installs eight collections whose slugs the host may rename and whose configs the host may
override, as long as billing's fields, unique constraints and slug survive.

Defaults are in [[src/plugin/slugs.ts#DEFAULT_SLUGS]]. [[src/plugin/plugin.ts#overridden]] validates
an override and re-applies billing's `beforeValidate` and `beforeChange` hooks after the host's, so
what is stored is what billing checked. Billing's own Local API calls always state `overrideAccess`;
through the admin and REST API, ledger rows are create-only (staff adjustments,
[[src/plugin/staff-entries.ts#prepareStaffEntry]]), balance snapshots are delete-only, payment and
subscription records are read-only, and packs and grants are edited by `catalog`.

## Charged collections

The `charges` option makes creating a document in a host collection pay for the work it records,
inside the write's transaction, so a rolled-back write is never charged.

[[src/plugin/charges.ts#chargedCollection]] adds hooks after the host's. **Reservation mode**
captures a reservation named in a hidden field, refusing it unless held, made for the same key and
meter, and owned by the payer. **Debit mode** charges the payer under a key derived from the data,
refusing the write with the debit's status; on databases without transactions it reserves instead
and captures once stored. Payload 3 on MongoDB is unsupported here (see [[testing#Known gaps]]).

## Billed jobs

Payload jobs can be billed by reserving first and letting the task capture on success or fail the
reservation after its last retry.

[[src/plugin/jobs.ts#queueBilled]] reserves then queues with the reservation in the job input; the
default key digests the input, so queueing the same input twice replays and queues nothing, unless
the earlier reservation ended keeping nothing, when a fresh hold is made and the job queues again.
[[src/plugin/jobs.ts#billedTask]] extends the hold at each attempt and counts failed attempts
against `retries` itself, because Payload's `onFail` does not say which attempt was the last.
[[src/plugin/jobs.ts#billedWorkflow]] fails the hold after its last retry only when the workflow
sets its own `retries`; otherwise the reservation lapses, and expiry is failure.

## Endpoints

Routes mount under Payload's API route plus a configurable base path (default `/billing`, so
`/api/billing`) and authenticate as public, session, manager, capability, or signed.

[[src/plugin/endpoints.ts#billingEndpoints]] assembles account reads, `POST /debit`, subscription,
reservation, history and commerce groups; commerce includes the review and gateway routes. Errors
share one safe-to-show shape built by [[src/plugin/endpoint-support.ts#fail]]. The route table is in
[[docs/http-api.md]].

## Clients

The browser and services talk to the routes through typed clients that share the wire schemas and a
15-second default timeout.

[[src/client.ts#createBillingClient]] covers the session, manager and service routes, not the staff,
webhook or reconcile ones;
[[src/service-client.ts#serviceBillingClient]] is a narrower client for a service account that
classifies failures as payer-side or unavailable. [[src/react.ts#createBillingHooks]] wraps one
account snapshot in a provider and hooks; [[src/gate.ts#gate]] and
[[src/plan-options.ts#planOptions]] read gating and pricing choices from the snapshot client-side.
The timeout is [[src/client-transport.ts#DEFAULT_TIMEOUT_MS]].
