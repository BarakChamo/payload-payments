# Subscriptions

Plans are billed by one **subscription provider**, passed to the plugin as `subscriptions`.
Stripe's is `stripeBilling(...).subscriptions` (see [Stripe](stripe.md)); the test host has a
deterministic one (`testSubscriptions`). Without a provider, every account is on the catalog's free
plan.

## Who decides what

**Billing** decides everything that is not money:

- the caller manages the account (a membership with `canManage`);
- the plan is offered to the account's type and is not invite-only;
- the account has no live subscription (`trialing`, `active`, `past_due` or `unpaid`);
- a trial is due: a plan's `trialDays` apply once per account, at any provider;
- a plan change is allowed by the catalog's `transitions`, and when it takes effect;
- how many credits an upgrade adds for the rest of the period.

**The provider** takes the money: a hosted checkout, an optional portal, pricing and applying plan
changes, and billing overage. It reports what happened back through billing's operations.

An account's effective plan comes from what the provider reported: paid coverage
(`billing-paid-periods`) or a current trial on its subscription (`billing-subscriptions`), with any
cancellation or change scheduled for later. Read it with `planOf(payload, catalog, accountId)`, or
`createAccountAccess(catalog).read(...)` for the plan with access grants applied.

## The `SubscriptionProvider` contract

```ts
interface SubscriptionProvider {
	readonly name: string // lower snake case; recorded on each subscription
	readonly startCheckout: (input: {
		payload: Payload
		account: Account
		plan: string
		annual: boolean
		trialDays: number // 0 when no trial is due
		returnUrl: string
	}) => Promise<Result<{ url: string }, GatewayError>>
	readonly openPortal?: (input: {
		payload: Payload
		account: Account
		returnUrl: string
	}) => Promise<Result<{ url: string }, GatewayError>>
	readonly changes?: PlanChanges
	readonly reportUsage?: (input: {
		payload: Payload
		account: Account
		subscription: SubscriptionRecord
		meter: string
		quantity: number
		key: string // the ledger key, unique per debit: use it for idempotency
	}) => Promise<void>
	readonly receiveNotice?: (payload: Payload, notice: Notice) => Promise<Result<void, NoticeError>>
	readonly accountRenamed?: (payload: Payload, account: Account) => Promise<void>
}
```

| Member           | Called when                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `startCheckout`  | A manager subscribes (`POST <basePath>/subscriptions/checkout`). Return the hosted checkout's URL.                                |
| `openPortal`     | A manager opens the billing portal. Without it, the portal route answers `BILLING_DISABLED`.                                      |
| `changes`        | A manager previews, confirms or undoes a plan change. Without it, the plan-change route answers `BILLING_DISABLED`.               |
| `reportUsage`    | A debit's overage could not be covered by credits and the meter bills overage. A failure is logged; the ledger keeps the overage. |
| `receiveNotice`  | A notice reaches `<basePath>/providers/<name>/webhook` that no payment gateway of the same name recognised. Verify it yourself.   |
| `accountRenamed` | The host calls `accountRenamed(payload, accountId)` from `payload-payments/plugin`.                                               |

### Reporting back

A provider writes billing's records only through these exports of `payload-payments/plugin`:

| Function                                                   | Records                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `recordSubscription(payload, record, req?)`                | A subscription as the provider reports it. Keyed by provider and reference; the latest report wins.                                   |
| `recordPaidPeriod(payload, catalog, period)`               | A paid stretch of a subscription, once per `key` (such as an invoice line id). It grants the plan's access and credits for that time. |
| `saveCustomerRef(payload, provider, accountId, reference)` | The account's customer at the provider.                                                                                               |
| `customerRefOf(payload, provider, accountId)`              | Reads it back.                                                                                                                        |
| `accountOfCustomer(payload, provider, reference)`          | The account a customer belongs to.                                                                                                    |
| `subscriptionOf(payload, accountId, statuses?)`            | The account's latest subscription in `statuses` (`LIVE_STATUSES` by default).                                                         |
| `subscriptionByReference(payload, provider, reference)`    | A subscription by its provider id.                                                                                                    |

`SubscriptionRecord` has `account`, `provider`, `reference`, `plan`, `status` (`incomplete`,
`trialing`, `active`, `past_due`, `unpaid` or `canceled`), `annual`, `periodStart`, `periodEnd`,
`trialEnd`, `cancelAt` and `scheduledChange` (`{ plan, at }`).

## Plan changes

A plan change is a preview, a confirmation and an optional undo, all through
`POST <basePath>/plan-change` (see [HTTP API](http-api.md#plan-changes)).

1. **Preview** (`{ operation: 'preview', accountId, plan }`). Billing resolves the change (kind
   `upgrade`, `downgrade`, `cancel` or `switch`, timing `immediate` or `renewal`), asks the
   provider to `price` it, and answers a quote: `amountDue`, `currency`, `additionalCredits`,
   `effectiveAt`, `expiresAt` and a `token`.
2. **Confirm** (`{ operation: 'confirm', accountId, token }`). Billing unseals the token, checks
   the change is still allowed, and asks the provider to `apply` exactly what was quoted. The
   result's `status` is `applied`, `scheduled` or `pending_payment` (with a `url` where the
   customer completes the payment).
3. **Undo** (`{ operation: 'undo', accountId }`) removes a scheduled change or cancellation
   (`status: 'restored'`).

The token seals the account, the plan, the provider state the change was priced against
(`binding`, such as the current price and period end) and the amount due. It is signed with a key
derived from the Payload secret and expires after ten minutes. A provider refuses `apply` when the
subscription no longer matches `binding`, so a confirmation never applies a stale price.

### `PlanChanges`

```ts
interface PlanChanges {
	readonly price: (input: ChangeInput & { at: Date }) => Promise<ChangePrice>
	readonly apply: (
		input: ChangeInput & {
			pricedAt: Date
			amountDue: number
			binding: ChangePrice['binding']
			key: string
		},
	) => Promise<ChangeOutcome>
	readonly undo: (input: Omit<ChangeInput, 'change'>) => Promise<void>
}
```

`ChangeInput` is `{ payload, account, subscription, change }`, where `change` is
`{ kind, timing, plan }`. `ChangePrice` is `{ currency, amountDue, period: { start, end }, binding }`;
charge nothing now for a change at renewal. `key` is stable per quote, for the provider's
idempotency. Throw `ChangeUnavailableError` (from `payload-payments/plugin`) with a message safe to
show when the subscription cannot take the change now; the route answers 409 `CHANGE_UNAVAILABLE`.

### Transitions

`transitions` in the catalog sets the timing of each plan pair:

```ts
defineBilling({
	// ...
	transitions: { pro: { team: 'renewal', starter: 'blocked' } },
})
```

Without an entry, upgrades and switches (by monthly price) apply now, and downgrades and
cancellations (moving to the free plan) apply at renewal. `blocked` refuses the change. Checkout
always applies immediately, and cancelling keeps the paid period.

## Overage

A meter with `overage: { unitAmount }` bills usage the account's credits cannot cover, instead of
refusing it, when the account's live subscription is with a provider that has `reportUsage`.
`unitAmount` is in the catalog currency's minor units per unit and may be fractional. Billing
records the overage on the ledger row and calls `reportUsage` once per debit key.

Only a metered debit through `POST <basePath>/debit` (the route `serviceBillingClient` calls) bills
overage, and not when it reserves. Server-side charges (`createAccountAccess`), billed jobs and
charged collections never do: when credits run out they fail with `INSUFFICIENT_CREDITS`.

## Writing a provider

Start from `testSubscriptions` in `src/plugin/testing/subscriptions.ts`, which implements every
member against signed test notices, and from Stripe's provider in `src/stripe/`. Prove it with the
plugin test host (see [Testing your integration](testing-your-integration.md)).
