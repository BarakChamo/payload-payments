This directory defines the high-level concepts, business logic, and architecture of this project
using markdown. It is managed by [lat.md](https://www.npmjs.com/package/lat.md) — a tool that
anchors source code to these definitions. Install the `lat` command with `npm i -g lat.md` and run
`lat --help`.

- [[overview]] — what payload-payments is, its entry points and the boundaries between them
- [[catalog]] — the typed billing catalog that declares meters, plans, credit types, packs and
  offers
- [[ledger]] — the append-only credit ledger, idempotency, the balance fold, lots, spending order
  and reservations
- [[commerce]] — credit packs, offers and access grants, payments, reversals, disputes and reviews
- [[gateways]] — the provider-neutral payment gateway contract and the flow the plugin runs for
  every gateway
- [[subscriptions]] — the subscription provider contract, plan-change quotes, transitions and
  overage
- [[stripe]] — the Stripe adapter: gateway, subscription provider, catalog sync and webhook checks
- [[plugin]] — the Payload plugin: accounts and access, origins, collections, charged collections,
  jobs, endpoints and clients
- [[testing]] — how the test suites are layered, the database and Payload matrix, and known gaps
- [[tests]] — specifications of the key tests, each tied to its test by an `@lat:` comment
