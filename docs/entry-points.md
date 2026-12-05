# Entry points

payload-payments ships as one package with several entry points. Import only the ones you need:
the billing model, the client and the gateway contract carry no Payload code, so they are safe in a
browser or in a service that never boots Payload.

| Import                             | Use it for                                                      | Needs                 |
| ---------------------------------- | --------------------------------------------------------------- | --------------------- |
| `payload-payments`                 | The billing model: `defineBilling`, allocation, the ledger fold | Nothing               |
| `payload-payments/changes`         | Wire schemas for plan-change previews and confirmations         | Nothing               |
| `payload-payments/http`            | Wire schemas for every billing route, typed by your catalog     | Nothing               |
| `payload-payments/client`          | `createBillingClient` and storefront helpers                    | Nothing               |
| `payload-payments/react`           | `createBillingHooks`: a provider and hooks over one snapshot    | `react` 19            |
| `payload-payments/admin`           | The account billing tab for Payload's admin                     | `payload` 4, `react` 19 |
| `payload-payments/gateway`         | The `PaymentGateway` contract and helpers for writing one       | Nothing               |
| `payload-payments/gateway/testing` | `describeGatewayContract` and `testGateway`                     | `vitest`              |
| `payload-payments/plugin`          | `billingPlugin`, accounts and access, `createAccountAccess`     | `payload`             |
| `payload-payments/plugin/testing`  | A minimal test host and a deterministic subscription provider   | `payload`             |
| `payload-payments/stripe`          | `stripeBilling` and the Stripe catalog sync                     | `payload`, `stripe` 23 |

`payload`, `stripe`, `react` and `vitest` are optional peer dependencies. Install the ones your
entry points need.

## Where each one runs

- **Shared code** (both server and browser): `payload-payments` for the catalog, plus `/http` and
  `/changes` when you validate requests yourself.
- **Your Payload server**: `/plugin` to install billing and to charge from server code, and
  `/stripe` for Stripe.
- **The browser**: `/client` and `/react`, typed by the same catalog.
- **Another service**: `/client` with the service account's credentials, to debit and reserve
  over HTTP.
- **A provider package**: `/gateway` to implement a payment gateway, and `/gateway/testing` to
  prove it.
- **Your tests**: `/plugin/testing` and `/gateway/testing`. See
  [Testing your integration](testing-your-integration.md).

## Guides by entry point

| Entry point                   | Guide                                                                          |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `payload-payments`            | [Concepts](concepts.md)                                                        |
| `/http`, `/changes`           | [HTTP API](http-api.md)                                                        |
| `/client`, `/react`           | [Client and React](client.md)                                                  |
| `/gateway`, `/gateway/testing` | [Payment gateways](gateways.md)                                               |
| `/plugin`                     | [Configuration](configuration.md), [Subscriptions](subscriptions.md)           |
| `/plugin/testing`             | [Testing your integration](testing-your-integration.md)                        |
| `/stripe`                     | [Stripe](stripe.md)                                                            |

Every export of every entry point is listed in the [API reference](api.md).
