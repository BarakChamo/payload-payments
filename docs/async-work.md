# Async work

Some work finishes after the request that asked for it: a render, an export or a model run. Charge
for it with a reservation. A reservation holds the cost when the work starts, so an account that
can't pay is refused up front. When the work ends, the reservation is captured, released or failed.

## The lifecycle

1. **Reserve.** `POST <base>/debit` with `reserve: true`, or `billing.reserve(...)` on the
   server. The account is refused now if it can't pay. The reservation lasts `ttlMinutes`: the
   meter's `reservation.ttlMinutes` by default, 10 if the meter sets none, and at most a day.
2. **Start the work** with the reservation id.
3. **Heartbeat.** Long work calls `extend` to move the expiry forward.
4. **End it:**
   - `capture` keeps the cost, all of it or `quantity` units, and refunds the rest;
   - `release` refunds everything;
   - `fail` keeps what `onFailure` says: `release` (the default), `capture`, or
     `{ capture: n }` units.
5. **Expiry.** If a worker dies and nobody ends the reservation, it lapses and is failed under its
   `onFailure` policy.

A UI reads `GET <base>/reservations/:id` for `status`: `held`, `captured`, `released` or
`expired`.

## Worked example: renders on an external workflow

The API reserves, then starts a workflow (Vercel Workflow, a queue worker, anything else). The
workflow uploads the result to a `renders` collection, and saving it captures the reservation.

```ts
// 1. The API route, as the service account.
const billing = serviceBillingClient({ baseUrl, apiKey })
const held = await billing.reserve({ userId, key: `render:${jobId}`, meter: 'render', quantity: 1 })
if (!held.ok) return refuse(held.error) // 'payer' (out of credits, locked...) or 'unavailable'
await startRenderWorkflow({ jobId, reservation: held.value.reservation })

// 2. The plugin: saving the render captures the reservation in the same transaction.
billingPlugin({
	// ...
	charges: {
		renders: { mode: 'reservation', meter: 'render', key: (data) => `render:${data.job}` },
	},
})

// 3. The workflow: heartbeat while it runs, upload on success, fail on a terminal error.
await billing.extend(reservation, 20)
await payload.create({
	collection: 'renders',
	data: { job: jobId, billingReservation: reservation, file },
})
// on a terminal error:
await billing.fail(reservation)
```

Give the render meter `reservation: { ttlMinutes: 20 }` so a dead workflow's reservation lapses
after 20 minutes. Saving the render checks that the reservation is held, was made for
`render:<job>` on the `render` meter, and belongs to the payer. See
[Charged collections](configuration.md#charged-collections).

## Payload jobs

`billing.queue` reserves and queues in one call. `billedTask` and `billedWorkflow` handle the rest:

```ts
import { billedTask, billedWorkflow, createAccountAccess } from 'payload-payments/plugin'

const billing = createAccountAccess(catalog)

export const renderTask = billedTask(catalog, {
	slug: 'render',
	retries: 2,
	inputSchema: [{ name: 'job', type: 'text', required: true }],
	handler: async ({ input }) => ({ output: await render(input.job) }),
})

// buildConfig({ jobs: { tasks: [renderTask] } })

const queued = await billing.queue(payload, {
	task: 'render',
	account,
	meter: 'render',
	input: { job: jobId },
})
if (!queued.ok) return refuse(queued.error) // e.g. INSUFFICIENT_CREDITS, nothing queued
```

- `queue` reserves the cost, then queues the job with the reservation in its `billingReservation`
  input. The key defaults to `job:<slug>:<digest of the input>`, so queueing the same input twice
  replays the first reservation and queues nothing (`replayed: true`), unless that reservation ended
  keeping nothing, when the job is reserved and queued again. Pass `key` to choose your own.
- Each attempt extends the reservation as it starts (`ttlMinutes` option, or the meter's), and
  refuses to run if the reservation already ended.
- Success captures the reservation.
- A failed attempt with retries left keeps it held. The attempt after the last retry fails it
  under its policy. Payload tells a task's `onFail` about every failed attempt, so billing counts
  attempts against the task's `retries` (the same rule on Payload 3 and 4).
- A `billedWorkflow` with its own `retries` fails the reservation after its last retry. Without
  them, the reservation lapses when no run finishes.

The handler must be a function, not a file path.
