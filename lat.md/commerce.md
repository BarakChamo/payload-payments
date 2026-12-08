# Commerce

Commerce covers what accounts buy: credit packs for money, offers for credits, access grants, and
the payment records whose refunds, disputes and reviews reverse or freeze credits.

## Credit packs

Packs sell credits for money and have two owners: code-owned packs from the catalog, and
admin-managed packs stored in `billing-credit-packs`.

- **Code-owned** packs change only in code and are never stored. Their keys are reserved: if a
  stored pack holds a key code later claims, code's pack sells and each boot logs the stored one
  ([[src/plugin/pack-seed.ts#reportShadowedPacks]]) until an admin archives it.
- **Admin-managed** packs are created, repriced and archived by the `catalog` capability, and
  checked against the catalog on every save except archiving, which always succeeds
  ([[src/packs.ts#parseCreditPack]]). Keys never change and packs are archived, not deleted, so
  payment history always names the same pack.

The storefront lists both by `sortOrder`, then key ([[src/plugin/packs.ts#packsOnSale]]). Starter
packs are seeded after the host's `onInit` by [[src/plugin/pack-seed.ts#creditPackBoot]]. A pack
issues one lot per credit type it grants ([[src/lots.ts#issueLots]]).

## Offers and access grants

An offer sells plan access for `durationDays` at a credit price; an access grant gives an account a
plan's features and limits until `expiresAt` without touching its subscription.

[[src/plugin/offers.ts#purchaseOffer]] writes the credit spend and the grant together. On
transactional databases they commit or fail together; on SQLite a retry with the same key writes
whatever is missing. Re-buying an active offer extends it from the current expiry.

Effective entitlements are the union of the base plan's features and active grants', with each limit
the largest ([[src/plugin/access-grants.ts#accountEntitlements]]). Grants add no credits or daily
allowances.

## Payments

A payment records money taken for a credit pack and moves from quote, to hosted checkout, to a
decision by lookup, to a one-time grant of the pack's lots.

1. **Quote.** [[src/money.ts#quotePack]] prices the pack in the requested currency, from an explicit
   price point or the primary price through a rate source ([[src/plugin/rates.ts#quoteIn]]). A
   pending payment is created with the quote, payable until `quoteExpiresAt`.
2. **Checkout.** The gateway opens a hosted checkout that closes at the quote's expiry, fitted to
   the gateway's own range ([[gateways#Plugin flow]]).
3. **Decision.** A lookup decides it ([[gateways#Decide by lookup]]).
4. **Grant.** Confirmation issues the lots exactly once
   ([[src/plugin/payments.ts#paymentOperations]]).

A paid amount, currency or provider differing from the recorded payment grants nothing
(`PAYMENT_MISMATCH`). Neither does a payment paid after [[src/plugin/payments.ts#lateAfter]], one
hour past the quote's expiry, judged by the provider's `paidAt` or, when it gives none, the time of
confirmation (`PAYMENT_LATE`). For a gateway payment, settling then fails the payment and logs an
error for an operator to refund it at the provider ([[src/plugin/gateways.ts#settle]]); product code
confirming a payment itself gets the error and the payment stays pending. The hour is a grace
period, stated in the code: a buyer who paid just before the checkout closed is not refused because
the provider reported late.

Payments taken outside any gateway are recorded by staff (provider `manual`) and confirmed at once,
or created and confirmed by product code via [[src/plugin/product-commerce.ts#productCommerce]]
after it verifies them itself (for example an app-store receipt).

`manual` is reserved: [[src/plugin/plugin.ts#billingPlugin]] refuses at boot a gateway with that
name, or two gateways with the same name. A payment's provider name decides which gateway may settle
it ([[src/plugin/gateways.ts#applyNotice]] only acts on payments recorded under the notifying
gateway's name), so a gateway named `manual` could look up, settle or fail staff-recorded payments.

### References and currencies

Billing names each payment by a 32-hex reference that fits every provider's rules, and stores
currencies in lower case with integer minor-unit amounts.

The provider's checkout id is kept as `checkoutRef` and its id for the money (used by refunds and
disputes) as `providerRef`; lookups by each are in [[src/plugin/payment-records.ts]].
[[src/money.ts#normalizeCurrency]] lower-cases ISO 4217 codes wherever they enter; a gateway changes
case at its own edge if its provider wants upper case.

## Reversals

A refund or lost chargeback reverses a payment's credits in proportion to the amount reversed;
unspent credits are removed and the catalog's `reversals` policy decides spent ones.

[[src/reversal.ts#reversalOf]] computes the reversal and [[src/plugin/payment-reversals.ts#reverse]]
applies it. For credits already spent, `absorb` writes them off (default for refunds); `debt`
(default for chargebacks) takes them from the account's other spendable credits, and whatever those
cannot cover becomes debt, repaid first from later credits. With `revokeAccess` (default), offer
access bought with credits from any of the payment's lots is revoked, even on a partial reversal
([[src/plugin/payment-reversals.ts#revokeFundedAccess]]). Each refund and each dispute state applies
once, keyed by the provider's refund or dispute id.

### Disputes

An open dispute freezes the payment's lots so they cannot be spent; a won dispute releases them and
a lost one charges back.

Frozen lots are excluded from the spendable set ([[src/lots.ts#spendableLots]]), so balances hide
them until a won or lost dispute row removes the payment from the disputed set
([[src/ledger.ts#applyDispute]]).

### Reviews

A review is staff's look at a payment, usually after a provider's early fraud warning, governed by
the `fraudWarnings` option: `log`, `flag` or `hold`.

The payment's `review` is `none`, `flagged`, `held` or `released`
([[src/plugin/payment-records.ts#paymentReviewSchema]]). [[src/plugin/payment-reviews.ts#review]]
flags the payment (`flag`) or holds it (`hold`), freezing its lots with a `review` row like a
dispute until [[src/plugin/payment-reviews.ts#releaseReview]]. A refund reverses frozen lots without
a release first, and any remainder stays frozen. A payment is flagged or held at most once (a held
payment ignores later warnings), and a released one is never reviewed again.