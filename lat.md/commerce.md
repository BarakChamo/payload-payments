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
  checked against the catalog on every save ([[src/packs.ts#parseCreditPack]]). Keys never change
  and packs are archived, not deleted, so payment history always names the same pack.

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

A paid amount or currency differing from the quote, or a first confirmation after
[[src/plugin/payments.ts#lateAfter]] (one hour past the quote's expiry), grants nothing: the payment
is failed and logged for an operator to refund. This protects against stale prices and replayed
checkouts.

Payments taken outside any gateway are recorded by staff (provider `manual`) and confirmed at once,
or created and confirmed by product code via [[src/plugin/product-commerce.ts#productCommerce]]
after it verifies them itself (for example an app-store receipt).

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
applies it. For credits already spent, `absorb` writes them off (default for refunds) and `debt`
makes the account owe them (default for chargebacks), repaid first from later credits. With
`revokeAccess` (default) access bought with reversed credits is revoked. Each refund and each
dispute state applies once, keyed by the provider's refund or dispute id.

### Disputes

An open dispute freezes the payment's lots so they cannot be spent; a won dispute releases them and
a lost one charges back.

Frozen lots are excluded from the spendable set, so balances, the snapshot and the admin view hide
them until release ([[src/reversal.ts#releaseEntry]]).

### Reviews

A review is staff's look at a payment, usually after a provider's early fraud warning, governed by
the `fraudWarnings` option: `log`, `flag` or `hold`.

The payment's `review` is `none`, `flagged`, `held` or `released`
([[src/plugin/payment-records.ts#paymentReviewSchema]]). [[src/plugin/payment-reviews.ts#review]]
marks a flagged payment; a held one also has its lots frozen by a `review` row, like a dispute,
until [[src/plugin/payment-reviews.ts#releaseReview]] or a refund, which reverses the frozen lots
without a release first. A warning applies once per `warningRef`, and a released payment is never
reviewed again.
