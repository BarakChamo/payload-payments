# Testing your integration

Two entry points help you test code built on billing without a payment provider:

- `payload-payments/plugin/testing`: a minimal Payload host with the plugin installed, and a
  deterministic subscription provider.
- `payload-payments/gateway/testing`: a deterministic payment gateway and the gateway contract
  suite. Needs `vitest`.

## The test host

`testHostConfig(options)` builds a Payload config with:

- `users`, who sign in by the `x-test-user` header (`USER_HEADER`) holding their id, and have a
  `role` of `user`, `admin`, `service` or `finance`;
- `accounts` (an account with `personalFor` set is that user's personal account; others are teams)
  and `account-members` (a `role` per member; `owner` and `admin` manage the account);
- the plugin, over the `testAccounts` port and the `testAccess` rules: `admin` and `service` are
  staff, `admin` manages the catalog and payments, `service` records usage.

The caller selects an account with the `x-test-account` header (`ACCOUNT_HEADER`).

```ts
import { sqliteAdapter } from '@payloadcms/db-sqlite'
import { getPayload } from 'payload'
import { testGateway } from 'payload-payments/gateway/testing'
import { testHostConfig } from 'payload-payments/plugin/testing'

const gateway = testGateway({ currencies: ['usd'] })

const payload = await getPayload({
	config: await testHostConfig({
		catalog,
		db: sqliteAdapter({ client: { url: 'file:./test.db' }, push: true }),
		payments: [gateway.gateway],
	}),
})
```

`TestHostOptions` takes every `billingPlugin` option except `accounts`, plus:

| Option       | Default         | Description                                                                       |
| ------------ | --------------- | --------------------------------------------------------------------------------- |
| `db`         | (required)      | The database adapter.                                                             |
| `hosts`      | `['localhost']` | Allowed purchase origins.                                                         |
| `access`     | `testAccess`    | The access rules.                                                                 |
| `accountIds` | `'number'`      | The account collection's id type: `'number'` or `'text'`.                         |
| `host`       | none            | Your own `onInit`, `endpoints`, `collections` and `jobs`, which the plugin keeps. |

### Driving routes

Call the plugin's routes through Payload's own request handling, with the test headers:

```ts
import { handleEndpoints } from 'payload'

const user = await payload.create({
	collection: 'users',
	data: { name: 'Ada' },
	overrideAccess: true,
})

const response = await handleEndpoints({
	config: payload.config,
	request: new Request('http://localhost/api/billing/credit-packs/checkout', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			origin: 'http://localhost',
			'x-test-user': String(user.id),
		},
		body: JSON.stringify({ accountId, pack: 'starter' }),
	}),
})
```

## The test gateway

```ts
const gateway = testGateway({ provider: 'test_gateway', currencies: ['usd'] })

// After a checkout started for `reference`:
gateway.pay(reference) // the provider takes the quoted amount
const notice = gateway.notice({ type: 'payment', reference }) // a signed notice

await handleEndpoints({
	config: payload.config,
	request: new Request('http://localhost/api/billing/providers/test_gateway/webhook', {
		method: 'POST',
		headers: notice.headers,
		body: notice.body,
	}),
})
// The plugin looked the payment up, confirmed it and issued the pack's credits.
```

Other controls:

- `fail(reference)`;
- `pay(reference, { amount, currency })`, to charge something other than the quote;
- `failNextLookup()`, to simulate an outage;
- `forged(reference)`, for a badly signed notice;
- refund and dispute notices (`{ type: 'refund', providerRef, refundRef, amount, succeeded }`,
  `{ type: 'dispute', providerRef, disputeRef, state }`, `{ type: 'fraudWarning', providerRef,
  warningRef }`).

Leave out the notice to test reconcile: call `GET /api/billing/payments/reconcile` with the bearer
secret.

The test gateway's `providerRef` for a reference is `pi_<reference>`. Its notices are signed with
HMAC-SHA256 of the body in the `x-test-signature` header, with `secret` (default
`test-gateway-secret`).

## The test subscription provider

`testSubscriptions(catalog, secret?)` is a deterministic `SubscriptionProvider` named
`test_subscriptions` (`TEST_SUBSCRIPTIONS`):

- its checkout URL names what was asked;
- it accepts signed `subscribed`, `renewed` and `canceled` notices on
  `<base>/providers/test_subscriptions/webhook`, signed like the test gateway's, with the same
  default secret;
- it prices an upgrade at the monthly price difference and applies changes at once or at renewal;
- it keeps usage reports in `usage` for assertions.

Sign a notice body with `hmac('sha256', 'test-gateway-secret', body)` and send it in the
`x-test-signature` header:

```ts
import { hmac } from 'payload-payments/gateway'
import { TEST_SIGNATURE_HEADER } from 'payload-payments/gateway/testing'

const body = JSON.stringify({
	type: 'subscribed',
	account: accountId,
	reference: 'sub_1',
	plan: 'pro',
})
const headers = {
	'content-type': 'application/json',
	[TEST_SIGNATURE_HEADER]: hmac('sha256', 'test-gateway-secret', body),
}
```

A `subscribed` notice may also carry `annual`, `trialDays` and `at` (when it started).

## Moving the clock

Billing reads the time with `new Date()`: reservation expiry, offer and grant expiry, credit lot
expiry and billing periods. A spy on `Date.now` alone does not move them. Fake `Date` instead:

```ts
vi.useFakeTimers({ toFake: ['Date'] })
vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
// ...reserve, then jump past the reservation's lifetime
vi.setSystemTime(new Date('2026-12-05T12:30:00Z'))
// reading it now fails the lapsed reservation under its onFailure policy
vi.useRealTimers()
```

Faking only `Date` leaves real timers running, so database drivers and Payload keep working.

## Testing your own gateway

Run `describeGatewayContract` against your gateway and a recorded or in-memory provider API; see
[Payment gateways](gateways.md#testing-a-gateway).

## Databases

Any Payload database adapter works with the test host. This repository's own suites run on
throwaway databases with no containers:

- SQLite in a temp file;
- Postgres from `embedded-postgres`;
- MongoDB from `mongodb-memory-server`, as a single-node replica set so transactions run.

See [TESTING.md](../TESTING.md).
