# Payment gateways

A **payment gateway** takes money for credit packs. It implements `PaymentGateway` from
`payload-payments/gateway`, which has no Payload code and no provider SDK in it. The billing plugin
is the one adapter that runs every gateway's flow, so a gateway only talks to its provider.

Pass gateways to the plugin in `payments`:

```ts
billingPlugin({
	// ...
	payments: [stripe.payments, acmePay({ secretKey })],
})
```

A checkout uses the gateway it names (`provider`), or the first one that charges in its currency.

## The flow the plugin runs

1. **Start.** `POST <basePath>/credit-packs/checkout` quotes the pack, creates a pending payment
   with a 32-hex reference, and calls `startCheckout`. The plugin keeps the returned `checkoutRef`
   (and a `customerRef`, if the gateway created a customer) and sends the browser to
   `redirectUrl`. If `startCheckout` fails, the payment is failed and the route answers 502 with
   the gateway's message.
2. **Notice.** The provider posts to `<basePath>/providers/<provider>/webhook`. The plugin passes
   the raw headers and body to `readNotice`. A `BAD_SIGNATURE` or `MALFORMED` notice answers 400
   and changes nothing.
3. **Decide.** For a `payment` hint, the plugin finds the payment by `reference` or `checkoutRef`
   and calls `lookup`. It never trusts the notice's own claims about the payment.
   - `paid`: confirm, with the amount and currency the lookup reports. If they differ from the
     quote, or the customer paid more than an hour after it expired, the payment is failed instead
     and logged for an operator to refund;
   - `failed`: fail;
   - `open` or `pending`: no change, unless the quote expired more than an hour ago, which fails it.

   A lookup that fails with `PROVIDER_UNAVAILABLE` or `INVALID_RESPONSE`, or a busy ledger,
   answers 503, so the provider delivers the notice again. Otherwise the route answers
   `acknowledgement()`. A notice about a payment billing did not start with this gateway, or one
   already confirmed, is acknowledged and ignored.

4. **Refunds and disputes.** A `refund` or `dispute` hint is applied from the verified notice to
   the payment whose `providerRef` it names: a refund once it has `succeeded`, once per `refundRef`,
   and a dispute once per decided state (`null` is ignored). A refund or dispute naming money billing
   did not take, such as a provider's own subscription invoice, reverses nothing and is logged
   (a dispute as a warning, since it still needs a response at the provider).
   A `fraudWarning` hint is applied the same way, by the `providerRef` it names: with the
   `fraudWarnings` option `log` (the default) it is logged; `flag` marks the payment's `review` as
   `flagged`; `hold` also freezes its unspent credits until staff release it. It applies once per
   `warningRef`, and a payment staff already released is left alone. One naming money billing did
   not take is logged.
5. **Unrelated.** An `unrelated` hint is handed to the subscription provider with the same name,
   when there is one and it has `receiveNotice`, so one provider keeps one webhook URL. Otherwise
   it is acknowledged and dropped.
6. **Reconcile.** With the `reconcile` option, a scheduler calls `<basePath>/payments/reconcile`
   to look up pending payments whose notice never came. See [Scheduling reconcile](scheduling.md).

## The contract

```ts
interface PaymentGateway {
	readonly provider: string // lower snake case, unique among the host's gateways, not `manual`
	readonly currencies: readonly string[] // lower-case ISO codes; empty accepts any
	readonly minimums?: Readonly<Record<string, number>> // per currency, in minor units
	readonly expiry?: { readonly minMinutes: number; readonly maxMinutes: number } // absent: checkouts never close
	readonly startCheckout: (
		request: CheckoutRequest,
	) => Promise<Result<StartedCheckout, GatewayError>>
	readonly lookup: (keys: PaymentKeys) => Promise<Result<PaymentOutcome, GatewayError>>
	readonly readNotice: (notice: Notice) => Promise<Result<NoticeHint, NoticeError>>
	readonly acknowledgement: () => Response // what the provider expects back for a notice
	readonly refund?: (request: RefundRequest) => Promise<Result<void, GatewayError>>
}
```

`Result` is `@tenets/result`'s `{ ok: true, value } | { ok: false, error }`; build values with its
`ok` and `err`.

### `startCheckout(request)`

| Field         | Description                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------- |
| `reference`   | Billing's payment reference: 32 hex characters. Send it to the provider as its reference.   |
| `amount`      | In the currency's minor units.                                                              |
| `currency`    | Lower case. Change case at your own edge if the provider wants upper case.                  |
| `description` | What the buyer sees, such as the pack's label.                                              |
| `customer`    | `{ id, name, reference? }`: the account paying, and its customer at this provider if known. |
| `returnUrl`   | Where the provider sends the buyer afterwards.                                              |
| `noticeUrl`   | This gateway's notice route, for providers that take a callback URL per checkout.           |
| `expiresAt`   | When the checkout must close, already fitted into `expiry`. Absent when `expiry` is absent. |

Answer `{ redirectUrl, checkoutRef, customerRef? }`. `redirectUrl` must be `https:`.
`checkoutRef` is whatever your `lookup` needs to find the payment again.

### `lookup({ reference, checkoutRef })`

Ask the provider what happened, and answer one of:

```ts
{ status: 'open' | 'pending' | 'failed', reference, summary }
{ status: 'paid', reference, amount, currency, providerRef, paidAt?, summary }
```

- `reference` must be the reference asked about.
- `amount` and `currency` are what was actually charged; any case is accepted.
- `providerRef` is the provider's id for the money, which refunds and disputes name.
- `paidAt` is when the customer paid. Report it if the provider does: billing uses it to accept a
  payment made on time but settled late. Without it, a payment confirmed more than an hour after its
  quote expired is refused.
- `summary` holds non-secret details for support, such as the provider's status words.

`NOT_FOUND` means the provider has no such payment.

### `readNotice({ headers, body })`

Verify the signature, then say what the notice is about:

```ts
{ kind: 'payment', reference?, checkoutRef? } // at least one of the two
{ kind: 'refund', providerRef, refundRef, amount, succeeded }
{ kind: 'dispute', providerRef, disputeRef, state: 'opened' | 'won' | 'lost' | null }
{ kind: 'fraudWarning', providerRef, warningRef } // optional: an early fraud warning
{ kind: 'unrelated' }
```

Refuse a bad signature with `{ code: 'BAD_SIGNATURE' }` and an unreadable body with
`{ code: 'MALFORMED' }`. A payment hint only has to identify the payment: the plugin looks it up.

### `refund(request)` (optional)

`{ reference, providerRef, amount, refunded, currency, idempotencyKey }`. Ask the provider to
refund; the credits are reversed when its `refund` notice arrives. Without `refund`, a staff refund
reverses the credits at once and the money is returned outside billing.

`amount` and `refunded` (what billing had already refunded before this request) are in the units
billing quoted. A provider that charged more than the quote, such as tax added on top, converts
them to its own amounts, and reports the refund's `amount` in billing's units in its notice.

### Errors

`GatewayError` is `{ code, provider, message, providerCode? }`. The `message` is shown to callers,
so it must never carry a key, a signature or a raw provider body.

| Code                   | Meaning                                                      |
| ---------------------- | ------------------------------------------------------------ |
| `INVALID_REQUEST`      | The request is incomplete or malformed.                      |
| `UNSUPPORTED_CURRENCY` | The gateway does not charge in that currency.                |
| `BELOW_MINIMUM`        | The amount is under the gateway's minimum for that currency. |
| `PROVIDER_UNAVAILABLE` | Network failure, timeout, 5xx or 429. Billing retries later. |
| `PROVIDER_REJECTED`    | The provider refused the request; `providerCode` says why.   |
| `NOT_FOUND`            | The provider has no such payment.                            |
| `INVALID_RESPONSE`     | The provider answered in an unexpected shape.                |

## Helpers

### `defineGateway(gateway)`

Wrap every gateway in `defineGateway`. It adds the checks every provider shares:

- refuses a malformed request (`INVALID_REQUEST`), a currency the gateway does not charge
  (`UNSUPPORTED_CURRENCY`) and an amount under its minimum (`BELOW_MINIMUM`) before calling the
  provider;
- fits `expiresAt` into `expiry`, or drops it when the gateway has no `expiry`;
- refuses a non-`https:` `redirectUrl` and a lookup answer about another payment
  (`INVALID_RESPONSE`);
- turns a thrown error in any call into `PROVIDER_UNAVAILABLE`;
- lower-cases `currencies` and the currency of a paid outcome.

`gatewayError(provider, code, message, providerCode?)` builds an error.

### `gatewayFetch(request)`

One bounded `fetch` (15 seconds by default) that parses the answer with a zod schema:

```ts
const result = await gatewayFetch({
	provider: 'acme_pay',
	url: 'https://api.acme-pay.example/v1/checkouts',
	init: { method: 'POST', headers, body: JSON.stringify(payload) },
	schema: checkoutSchema,
	timeoutMs: 10_000, // optional
	rejectionCode: (body) => readCode(body), // optional: the provider's code in a 4xx body
	fetch: recordedFetch, // optional: for tests
})
```

Network failures, timeouts, 5xx and 429 become `PROVIDER_UNAVAILABLE`; any other 4xx becomes
`PROVIDER_REJECTED`; a 2xx that is not JSON or not the schema's shape becomes `INVALID_RESPONSE`.

### `resultCodeReader(codes)`

For providers that answer HTTP 200 with a failure code inside:

```ts
const read = resultCodeReader({
	provider: 'acme_pay',
	code: (body) => (body as { code?: string }).code,
	ok: ['00'],
	notFound: ['02'],
})
const checked = read(body) // ok(body), or NOT_FOUND / PROVIDER_REJECTED with providerCode
```

### Signatures

`hmac(algorithm, key, data, encoding?)` computes a keyed hash (`sha1`, `sha256` or `sha512`; hex
or base64), and `constantTimeEqual(a, b)` compares signatures in constant time.

## Testing a gateway

`payload-payments/gateway/testing` needs `vitest` as a dev dependency.

### The contract suite

Every gateway should pass `describeGatewayContract` against recorded provider answers:

```ts
import { describeGatewayContract } from 'payload-payments/gateway/testing'

describeGatewayContract('acme_pay', () => {
	const provider = fakeAcmePay() // your recorded or in-memory provider API
	return {
		gateway: acmePay({ secretKey: 'test', fetch: provider.fetch }),
		checkout: {
			reference: '0123456789abcdef0123456789abcdef',
			amount: 750_000,
			currency: 'ngn',
			description: '100 credits',
			customer: { id: 'account-1', name: 'Ada' },
			returnUrl: 'https://app.example.com/billing',
			noticeUrl: 'https://app.example.com/api/billing/providers/acme_pay/webhook',
		},
		arrange: {
			open: (reference) => provider.setStatus(reference, 'open'),
			paid: (reference) => provider.setStatus(reference, 'paid'),
			failed: (reference) => provider.setStatus(reference, 'failed'),
		},
		notices: {
			payment: (reference) => provider.signedNotice(reference),
			forged: (reference) => provider.forgedNotice(reference),
			unrelated: () => provider.signedNotice(undefined),
		},
		unsupportedCurrency: 'jpy', // optional
	}
})
```

It checks that:

- a checkout opens on an `https:` page with a checkout id;
- refused requests never reach the provider;
- lookups report each state, about the payment asked;
- a genuine notice names the payment and a forged one is refused;
- unrelated notices are recognised.

### `testGateway(options?)`

A deterministic gateway for testing your own billing flows without a provider: checkouts in
memory, HMAC-signed notices in the `x-test-signature` header (`TEST_SIGNATURE_HEADER`), and
controls:

| Control                    | Effect                                                        |
| -------------------------- | ------------------------------------------------------------- |
| `pay(reference, charged?)` | The provider takes the money, as quoted or as `charged` says. |
| `fail(reference)`          | The payment fails.                                            |
| `failNextLookup()`         | The next lookup answers `PROVIDER_UNAVAILABLE`.               |
| `notice(body)`             | A signed notice, such as `{ type: 'payment', reference }`.    |
| `forged(reference)`        | A notice with a wrong signature.                              |
| `checkoutOf(reference)`    | The checkout as the test provider holds it.                   |
| `refunds`                  | Refunds the gateway was asked for.                            |

Options: `provider` (default `test_gateway`), `currencies`, `minimums`, `expiry` and `secret`.
See [Testing your integration](testing-your-integration.md).

## Walkthrough: Acme Pay

[`examples/custom-gateway`](../examples/custom-gateway) is a complete gateway for a fictional
provider, Acme Pay, which:

- answers 200 with a result code;
- signs notices with HMAC-SHA512;
- wants upper-case currencies.

The example covers:

1. the gateway, built with `defineGateway`, `gatewayFetch`, `resultCodeReader`, `hmac` and
   `constantTimeEqual`;
2. an in-memory fake of the Acme Pay API;
3. the contract suite run against the fake;
4. the gateway installed in the plugin, with a purchase run from checkout to credits.

Stripe's gateway, [`src/stripe/payments.ts`](../src/stripe/payments.ts), is the production
reference.

## Checklist

- [ ] `provider` is lower snake case and unique; notices go to
      `<basePath>/providers/<provider>/webhook`.
- [ ] `currencies` and `minimums` match what the provider accepts.
- [ ] `expiry` matches the provider's checkout lifetime, or is absent.
- [ ] `startCheckout` sends `reference` as the provider's reference and returns a `checkoutRef`
      that `lookup` can use.
- [ ] `lookup` reports what was charged, in minor units, when it was paid, and the provider's id for
      the money.
- [ ] `readNotice` verifies signatures in constant time and refuses anything unverified.
- [ ] Error messages carry no secrets or raw provider bodies.
- [ ] The gateway passes `describeGatewayContract`.
