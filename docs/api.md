# API reference

Every public export, by entry point. Each export's declaration carries its full documentation.

## `payload-payments`

The billing model, independent of storage and of any provider. Safe in browsers.

| Export                                                                                                                                                                                        | Description                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `defineBilling(input)`                                                                                                                                                                        | Parses a catalog and types it by its own keys. Throws listing every problem. |
| `keysOf(record)`, `planAccounts(catalog, plan)`, `roundCredits`                                                                                                                               | Catalog helpers.                                                             |
| `ACCOUNT_TYPES`, `CREDITS`, `DEFAULT_CREDIT_TYPE`, `BUILT_IN_REASONS`                                                                                                                         | Constants.                                                                   |
| `allocate(catalog, request)`, `price`, `pay`, `available`, `allocateCredits(catalog, funds, credits)`                                                                                         | How a debit is priced and paid.                                              |
| `project(catalog, entries, from?)`, `applyEntry`                                                                                                                                              | Fold ledger entries into a `BalanceState`.                                   |
| `EMPTY_BALANCE`, `dayOf`, `lotId`, `balanceStateSchema`, `foldFingerprint`                                                                                                                    | Balance state and its cache key.                                             |
| `issueLots`, `spendableLots`, `drawFrom`, `balancesByType`, `dueExpiries`                                                                                                                     | Credit lots.                                                                 |
| `RESERVATION_MINUTES`, `MAX_RESERVATION_MINUTES`, `reservationTerms`, `holdExpired`, `holdExpiresAt`, `keptOnFailure`, `outcomeEntry`, `extensionEntry`, `withSettled`, `failurePolicySchema` | A reservation's lifetime, failure policy and ledger rows.                    |
| `reversalOf`, `releaseEntry`, `withReleased`                                                                                                                                                  | Reversals and reservation releases.                                          |
| `currencyCode`, `normalizeCurrency`, `minorDigits`, `needsRate`, `quotePack`, `refundFraction`                                                                                                | Currencies and pack quotes.                                                  |
| `parseCreditPack(catalog, input)`                                                                                                                                                             | Checks a pack against the catalog.                                           |
| `currentPeriod(now, subscription?)`                                                                                                                                                           | The allowance window.                                                        |
| `actionAccess`, `windowGrant`, `planTransition`                                                                                                                                               | Meter availability, prorated grants and plan-change policy.                  |

Types:

- **Catalog:** `BillingCatalog`, `CatalogInput`, `AccountType`, `MeterInput`, `PlanInput`,
  `CreditTypeInput`, `OfferInput`, `ConversionInput`, `ReversalsInput`, `ReversalPolicy`,
  `CreditPack`, `CreditPackInput`, `CodeCreditPackInput` and `PackError`.
- **Ledger and lots:** `LedgerEntry`, `EntryKind`, `BalanceState`, `PeriodTotals`, `Lot`,
  `IssuedLot`, `Draw`, `Hold`, `TypeBalance` and `Reversal`.
- **Debits and reservations:** `Allocation`, `AllocationRequest`, `Funds`, `PeriodUsage`, `Payment`,
  `InsufficientCredits`, `FailurePolicy`, `InvalidReservation` and `OutcomeCatalog`.
- **Quotes and periods:** `Quote`, `QuoteError`, `Rate` and `Period`.

## `payload-payments/changes`

`planChangeRequest`, `planQuote` (`PlanQuote`) and `changeResult`: zod schemas for
`POST <base>/plan-change`.

## `payload-payments/http`

| Export                                                                                                                                                                                                                              | Description                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `billingSchemas(catalog)`                                                                                                                                                                                                           | `{ catalog, accounts }` schemas typed by the catalog's keys. |
| `accountsResponseSchema` (`AccountsResponse`, `BillingAccount`), `providerSchema`                                                                                                                                                   | `GET <base>/accounts`.                                       |
| `publicCatalog(catalog, packs)`                                                                                                                                                                                                     | The public catalog projection.                               |
| `debitResponseSchema` (`DebitRequest`, `DebitResponse`), `allocationSchema`, `DEBIT_ERROR_CODES` (`DebitErrorCode`)                                                                                                                 | `POST <base>/debit`.                                         |
| `reservationSchema` (`ReservationResponse`), `RESERVATION_STATUSES`, `captureRequestSchema`, `extendRequestSchema`, `failurePolicySchema` (`FailurePolicy`, `ReservationTerms`), `RESERVATION_ERROR_CODES`                          | Reservations.                                                |
| `releaseResponseSchema`, `reservationStatusSchema`                                                                                                                                                                                  | The original release route and the `released` flag.          |
| `historyPageSchema` (`HistoryPage`), `historyEntrySchema` (`HistoryEntry`), `paymentsPageSchema` (`PaymentsPage`), `paymentSummarySchema` (`PaymentSummary`), `subscriptionResponseSchema` (`SubscriptionResponse`), `HISTORY_PAGE` | An account's history.                                        |
| `checkoutRequestSchema` (`CheckoutRequest`), `checkoutResponseSchema`                                                                                                                                                               | Checkouts.                                                   |
| `offerPurchaseRequestSchema` (`OfferPurchaseRequest`), `offerPurchaseResponseSchema`                                                                                                                                                | Offers.                                                      |
| `refundRequestSchema`, `refundResponseSchema`                                                                                                                                                                                       | Refunds.                                                     |
| `billingErrorResponseSchema` (`BillingErrorResponse`)                                                                                                                                                                               | The error body.                                              |

## `payload-payments/client`

`createBillingClient(catalog, fetch?, { base?, timeoutMs? })` (`BillingClientOptions`, `PageRequest`,
`CallFailure`);
`serviceBillingClient({ baseUrl, apiKey, header?, base?, timeoutMs?, fetch? })` (`ServiceBillingClient`,
`ServiceClientOptions`, `ServiceCharge`, `ServiceReservation`, `ServiceError`, `PAYER_CODES`);
`forwardingFetch(headers, fetch?)`; `gate(snapshot, check, accountId?, now?)` (`GateCheck`,
`GateResult`, `GateReason`, `GateSnapshot`); the plan-choice helpers `planOptions(account, catalog)`
(`PlanOption`, `PlanOptionPlan`, `PlanOptionsAccount`, `PlanOptionState`), `canUndoChange(account)`
(`UndoAccount`) and `pendingChange(account)` (`PendingAccount`, `PendingChange`); the storefront
helpers `sellingCurrencies`,
`packPrice`, `formatMoney` and `packContents` (types `PackPrice`, `StorefrontPack`,
`StorefrontGrant`, `StorefrontSnapshot`); and the labels `planPriceLabel`, `packLotsLabel`,
`priceLabel` and `creditsPerPeriodLabel` (`LabelWords`, `PricedPlan`, `Interval`). See [Client and
React](client.md).

## `payload-payments/react`

`createBillingHooks(load, meters)` returns `BillingProvider` (`{ children, initial? }`,
`BillingProviderProps`), `useBillingAccount`, `useBillingAction`, `useBillingFeature` and
`useBillingLimit`. `BillingSnapshot<T>` is the `Result` the provider holds. See
[Client and React](client.md#react-hooks).

## `payload-payments/gateway`

| Export                                                                                                                                                                            | Description                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `PaymentGateway`, `CheckoutRequest`, `StartedCheckout`, `PaymentKeys`, `PaymentOutcome`, `OutcomeSummary`, `Notice`, `NoticeHint`, `RefundRequest`, `GatewayError`, `NoticeError` | The contract (types).                    |
| `defineGateway(gateway)`, `gatewayError(provider, code, message, providerCode?)`                                                                                                  | Shared checks, and building errors.      |
| `gatewayFetch(request)` (`GatewayRequest`), `resultCodeReader(codes)` (`ResultCodes`)                                                                                             | Provider HTTP.                           |
| `hmac(algorithm, key, data, encoding?)`, `constantTimeEqual(a, b)`                                                                                                                | Notice signatures.                       |
| `sells(gateway, currency)`                                                                                                                                                        | Whether a gateway charges in a currency. |

See [Payment gateways](gateways.md).

## `payload-payments/gateway/testing`

`describeGatewayContract(name, setup)` (`GatewayFixture`), `testGateway(options?)` (`TestGateway`,
`TestGatewayOptions`) and `TEST_SIGNATURE_HEADER`. Needs `vitest`.

## `payload-payments/admin`

| Export                                           | Description                                                                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `AccountBillingView` (`AccountBillingViewProps`) | The account billing tab, a React server component for Payload 4's admin. See [Configuration](configuration.md#account-billing-tab). |

## `payload-payments/plugin`

| Export                                                                                                                                                                                                                               | Description                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billingPlugin(options)` (`BillingPluginOptions`, `BillingCollectionOptions`, `ReconcileOptions`, `FraudWarnings`, `CollectionCharge`, `ChargeData`)                                                                                 | The plugin. See [Configuration](configuration.md).                                                                                                                                                              |
| `BillingAccounts`, `BillingAccess`, `BillingRule`, `Account`, `AccountMembership`, `BillingUser`, `BillingSession`, `roleAccess(roles)`                                                                                              | What the host supplies.                                                                                                                                                                                         |
| `DEFAULT_SLUGS`, `BillingCollection`, `BillingSlugs`                                                                                                                                                                                 | Collection names and slugs.                                                                                                                                                                                     |
| `createAccountAccess(catalog)`                                                                                                                                                                                                       | Server-side operations: `read`, `forSession`, `grant`, `credit`, `spend`, `balance`, `buyOffer` and `payments` (`create`, `confirm`, `fail`, `reverse`, `dispute`, `review`, `releaseReview`, `byProviderRef`). |
| `captureReservation(req, operation, key)`                                                                                                                                                                                            | Captures a reservation in the request's transaction. A reservation is a `Reservation` (`status: ReservationStatus`); its methods fail with `ReservationError`.                                                  |
| `billedTask(catalog, task, options?)`, `billedWorkflow(catalog, workflow, options?)`, `RESERVATION_INPUT` (`BilledJob`, `BilledOptions`, `QueuedJob`, `QueueError`, `TaskShapes`)                                                    | Payload jobs paid by a reservation queued with `billing.queue`. See [Async work](async-work.md).                                                                                                                |
| `requireFeature(catalog, feature)`, `requirePlan(catalog, plans)`, `requireMeter(catalog, meter, quantity?)`, `withBilling(catalog, gates, handler)` (`BillingGate`, `BillingCall`, `AccountRead`, `GateRefusal`, `GateRefusalCode`) | Gate collections and endpoints on the session payer. See [Gates](#gates).                                                                                                                                       |
| `accountRenamed(payload, accountId)`                                                                                                                                                                                                 | Tell the subscription provider an account was renamed.                                                                                                                                                          |
| `planOf(payload, catalog, accountId, now?)` (`PlanState`), `accountEntitlements`                                                                                                                                                     | Read an account's plan and access.                                                                                                                                                                              |
| `fixedRates(name, rates)` (`RateSource`)                                                                                                                                                                                             | Exchange rates.                                                                                                                                                                                                 |
| `SubscriptionProvider`, `PlanChanges`, `PlanChange`, `ChangeInput`, `ChangePrice`, `ChangeOutcome`, `ChangeUnavailableError`                                                                                                         | For subscription providers.                                                                                                                                                                                     |
| `recordSubscription`, `subscriptionOf`, `subscriptionByReference`, `LIVE_STATUSES` (`SubscriptionRecord`, `SubscriptionStatus`), `recordPaidPeriod` (`PaidPeriod`)                                                                   | Recording what a provider reports.                                                                                                                                                                              |
| `customerRefOf`, `saveCustomerRef`, `accountOfCustomer`                                                                                                                                                                              | Provider customers.                                                                                                                                                                                             |

Result types: `CreditBalance`, `DebitError`, `DebitResult`, `IssueError`, `NoBillingAccount`,
`OfferError`, `OfferPurchase`, `PaymentOperations`, `PaymentRecord`, `PaymentRequest`,
`ProductCommerce`, `UnknownPack`.

### `createAccountAccess(catalog)`

```ts
const billing = createAccountAccess(catalog)

await billing.read(payload, accountId) // { plan, hasFeature(key), limit(key), grants }
await billing.forSession(req) // the session's payer, then read()
await billing.balance(payload, accountId) // { credits, balances, debt, held, remaining }
await billing.credit(payload, { account, key, grants: { credits: 50 }, reason: 'signup' })
await billing.spend(payload, { account, key, credits: 5, label: 'Level 3' })
await billing.buyOffer(payload, { account, offer: 'day_pass', key })
await billing.grant(payload, { account, plan: 'pro', key, reason: 'Evaluation', expiresAt })
await billing.queue(payload, { task: 'render', account, meter: 'render', input: { job } }) // reserve, then queue
await billing.payments.create(payload, {
	account,
	pack: 'starter',
	currency: 'eur',
	provider: 'app_store',
})
await billing.payments.confirm(payload, { reference, provider: 'app_store', providerRef })
```

These calls check no permissions: authorize the actor and the account before calling. Pass the Payload
request (`req`) where accepted to join an enclosing transaction.

### Gates

`requireFeature`, `requirePlan` and `requireMeter` return Payload access functions that admit the
session's payer: the account the session selected, or the caller's personal account.

```ts
import { requireFeature, requireMeter, requirePlan, withBilling } from 'payload-payments/plugin'

access: {
	create: requireFeature(catalog, 'css_export'), // the plan or an access grant carries it
	read: requirePlan(catalog, ['pro', 'team']), // on one of these plans, directly or by grant
	update: requireMeter(catalog, 'render', 4), // can pay for four renders now
}
```

`requireMeter` checks that the plan unlocks the meter, today's limit has room, and the allowance,
credits or overage billing pay. It charges nothing; charge in the write that follows.

`withBilling(catalog, gates, handler)` wraps an endpoint handler in one gate or a list, checked in
order:

```ts
{
	path: '/export',
	method: 'post',
	handler: withBilling(catalog, [{ plan: ['pro'] }, { meter: 'render' }], async (req, { account, read }) => {
		const { plan } = await read()
		return Response.json({ account: account.id, plan })
	}),
}
```

A caller who is not signed in gets 401 `UNAUTHENTICATED`. A refused caller gets 403 with
`NO_ACCOUNT`, `FEATURE_LOCKED`, `PLAN_REQUIRED`, `QUOTA_EXHAUSTED` or `INSUFFICIENT_CREDITS`, in
billing's error body (`{ error: { code, message } }`). The payer, its plan and its balance are read
once per request on `req.context`, however many gates and `read()` calls there are.

## `payload-payments/plugin/testing`

`testHostConfig(options)` (`TestHostOptions`), `testAccounts`, `testAccess`, `USER_HEADER`,
`ACCOUNT_HEADER`, `testSubscriptions(catalog, secret?)` (`TestSubscriptions`, `TestUsage`) and
`TEST_SUBSCRIPTIONS`. See [Testing your integration](testing-your-integration.md).

## `payload-payments/stripe`

| Export                                                                                                                   | Description                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `stripeBilling(catalog, settings, client?)` (`StripeBilling`, `StripeSettings`)                                          | Stripe's gateway and subscription provider.                                                    |
| `stripeClient({ secretKey, timeoutMs?, maxNetworkRetries? })`                                                            | The Stripe client billing builds: 20 s timeout, 1 retry by default.                            |
| `syncStripeCatalog(stripe, catalog, options?)` (`StripeSyncPlan`, `StripePortalOptions`)                                 | Creates the products, tax-exclusive prices, meters and portal configuration the catalog needs. |
| `STRIPE_WEBHOOK_EVENTS`, `stripeWebhookUrl(origin, basePath?)`                                                           | The events billing handles, and the URL it serves them at.                                     |
| `checkStripeWebhook(stripe, url, options?)` (`StripeWebhookCheck`)                                                       | Checks, and with `fix` repairs, an endpoint's subscribed events.                               |
| `desiredStripeCatalog(catalog)`, `planStripeChanges(desired, existing)` (`ExistingStripeCatalog`, `ExistingTaxBehavior`) | The pure parts of the sync.                                                                    |
| `planLookupKey`, `overageLookupKey`, `meterEventName`                                                                    | Stripe names derived from the catalog.                                                         |

See [Stripe](stripe.md).
