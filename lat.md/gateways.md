# Gateways

A payment gateway takes money for credit packs through a small, Payload-free contract; the plugin is
the single adapter that runs the checkout, decision, reversal and reconcile flow for every gateway.

## Contract

[[src/gateway/contract.ts#PaymentGateway]] has a provider name, accepted currencies, optional
minimums and checkout expiry range, and four operations: start a checkout, look up a payment, read a
notice and acknowledge it, plus optional refunds.

The provider name should be lower snake case (documented, not checked), must be unique among the
host's gateways, and is never `manual` ([[commerce#Payments]]); uniqueness and `manual` are enforced
at boot. [[src/gateway/define.ts#defineGateway]] validates a gateway and its answers;
[[src/gateway/fetch.ts#gatewayFetch]] and [[src/gateway/signatures.ts#hmac]] /
[[src/gateway/signatures.ts#constantTimeEqual]] help write one. A checkout uses the gateway it names
if that gateway [[src/gateway/contract.ts#sells]] in the currency (otherwise 400
`UNSUPPORTED_PROVIDER`), or else the first that does.

## Plugin flow

[[src/plugin/gateways.ts]] starts checkouts for pending payments and settles them from notices or
reconcile runs; [[src/plugin/gateway-endpoints.ts#gatewayEndpoints]] mounts the routes.

- **Start.** [[src/plugin/gateways.ts#startGatewayCheckout]] keeps the returned `checkoutRef` (and
  `customerRef`) and the route returns the hosted page's URL for the client to open; a refused
  checkout fails the payment and answers 502.
- **Notice.** `<base>/providers/<name>/webhook` hands raw headers and body to `readNotice`. A bad
  signature or malformed notice answers 400 and changes nothing.
- **Refunds, disputes and fraud warnings** are applied from the verified notice to the payment whose
  `providerRef` it names, once per refund, dispute state or warning ([[commerce#Reversals]]). Ones
  naming money billing did not take are logged ([[src/plugin/gateways.ts#logUnsold]]) and reverse
  nothing.
- **Unrelated** notices go to the subscription provider with the same name, so one provider keeps
  one webhook URL ([[subscriptions#Provider contract]]).

[[src/plugin/gateways.ts#applyNotice]] dispatches these hints.

## Decide by lookup

A notice never decides a payment by its own claims: it only triggers a lookup, and the provider's
lookup answer decides, so a forged or replayed webhook cannot grant credits.

`paid` confirms with the amount and currency the lookup reports, `failed` fails, and
`open`/`pending` change nothing unless the quote closed more than an hour ago. A lookup that fails
with `PROVIDER_UNAVAILABLE` or `INVALID_RESPONSE`, or a busy ledger, answers 503 so the provider
redelivers. Notices about payments already confirmed or not started by this gateway are acknowledged
and ignored.

## Reconcile

With the `reconcile` option, a scheduler calls `<base>/payments/reconcile` with a bearer secret to
look up pending payments whose notice never came.

[[src/plugin/gateways.ts#reconcile]] walks [[src/plugin/payment-records.ts#pendingCheckouts]] and
reports a [[src/plugin/gateways.ts#ReconcileReport]]. Because reading balances also sweeps expiries
([[ledger#Expiry by reading]]), the same schedule can cover both; recipes are in
[[docs/scheduling.md]].

## Contract suite

A new gateway is proven without a sandbox account:
[[src/gateway/testing/contract-suite.ts#describeGatewayContract]] drives any gateway through the
contract, and [[src/gateway/testing/test-gateway.ts#testGateway]] is a deterministic reference
implementation.

The custom gateway example ([[examples/custom-gateway]]) and the Stripe gateway over a fake
transport both pass it.
