# Documentation

New here? Start with the [Quick start](../README.md#quick-start), then read [Concepts](concepts.md).

## Guides

- [Concepts](concepts.md): accounts, the catalog, the ledger, lots and spending order,
  reservations, packs, offers, payments, reversals
- [Async work](async-work.md): reservations for work that finishes later: external workers,
  charged collections and billed Payload jobs
- [Configuration](configuration.md): every `billingPlugin` option, collections, accounts, access,
  rates, seed packs and migrations
- [Subscriptions](subscriptions.md): the `SubscriptionProvider` contract, plan changes,
  transitions and overage
- [Payment gateways](gateways.md): the `PaymentGateway` contract, helpers, the contract suite and a
  full walkthrough
- [Stripe](stripe.md): setup, the shared webhook, Adaptive Pricing, tax and the subscription provider
- [Scheduling reconcile](scheduling.md): running reconcile and expiry sweeps on Vercel Cron, GitHub
  Actions, cron, Kubernetes or Payload jobs
- [Testing your integration](testing-your-integration.md): the test host, test gateway and test
  subscription provider

## Reference

- [Entry points](entry-points.md): what each subpackage is for and what it needs
- [HTTP API](http-api.md): every route, with authentication, requests and responses
- [Client and React](client.md): `createBillingClient`, storefront helpers and `createBillingHooks`
- [API reference](api.md): every export, by entry point

## Examples

[Self-contained examples](../examples/README.md), each with a README and tests that run in this
repository's suite:

- [Credits and meters](../examples/credits-and-meters): packs, meters, reservations and the client
- [Custom gateway](../examples/custom-gateway): a gateway for a fictional provider, passing the
  contract suite
- [Stripe subscriptions](../examples/stripe-subscriptions): Stripe for packs and subscriptions
- [Accounts and access](../examples/accounts-and-access): organizations as accounts, custom access,
  slugs and overrides

## Project

- [Changelog](../CHANGELOG.md)
- [Contributing](../CONTRIBUTING.md) and [Testing](../TESTING.md)
- [Releasing](../RELEASING.md)
- [Security](../SECURITY.md)
