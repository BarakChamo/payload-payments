/**
 * @description Billed Payload jobs. `queueBilled` reserves what a job's work will cost, then queues
 * the job with the reservation in its input, so an account that cannot pay is refused at queue
 * time. `billedTask` and `billedWorkflow` wrap a task's or workflow's handler: each attempt extends
 * the reservation as it starts, success captures it, and the final failed attempt fails it under
 * its policy. Payload tells a task's `onFail` about every failed attempt, not which one was the
 * last, so the wrappers count attempts against the configured retries. A workflow without its own
 * `retries` leaves its reservation to lapse: expiry is failure.
 */

import { createHash } from 'node:crypto'

import { invariant } from '@tenets/invariant'
import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Field, Payload, PayloadRequest, TaskConfig, WorkflowConfig } from 'payload'
import { z } from 'zod'

import type { FailurePolicy } from '../http-commands.js'
import type { BillingCatalog } from '../index.js'
import { accountById } from './accounts.js'
import { debit } from './ledger.js'
import type { DebitError } from './ledger.js'
import { endReservation, extendReservation, reservationOf } from './reservations.js'

/** @description The job input field that carries the reservation. */
export const RESERVATION_INPUT = 'billingReservation'

/** @description What a billed job costs, whose account pays, and the job to queue. */
export type BilledJob = {
	readonly account: string
	readonly meter: string
	/** @description Units of the meter; 1 by default. */
	readonly quantity?: number | undefined
	/** @description The job's input; billing adds the reservation to it. */
	readonly input: Readonly<Record<string, unknown>>
	/** @description The operation's key; `job:<slug>:<digest of the input>` by default. */
	readonly key?: string | undefined
	readonly ttlMinutes?: number | undefined
	readonly onFailure?: FailurePolicy | undefined
	/** @description The jobs queue; Payload's default queue by default. */
	readonly queue?: string | undefined
} & ({ readonly task: string } | { readonly workflow: string })

/** @description Why a billed job was not queued: the debit's refusal, or no such account. */
export type QueueError =
	| DebitError
	| { readonly code: 'NO_BILLING_ACCOUNT'; readonly message: string }

/** @description A queued billed job, or the earlier one its key replayed. */
export interface QueuedJob {
	readonly reservation: string
	/** @description The queued job's id; absent when the key replayed an earlier reservation. */
	readonly job?: string | number | undefined
	readonly replayed: boolean
}

/** @description What the billed wrappers take beyond the job's own config. */
export interface BilledOptions {
	/**
	 * @description How long each attempt extends the reservation from its start; the meter's
	 * `reservation.ttlMinutes`, or 10.
	 */
	readonly ttlMinutes?: number | undefined
}

const reservationInput = z.object({ [RESERVATION_INPUT]: z.string().min(1) })

const reservationField: Field = {
	name: RESERVATION_INPUT,
	type: 'text',
	required: true,
	admin: { hidden: true },
}

/** @description The default key of a job: its slug and a digest of its input. */
function jobKey(slug: string, input: Readonly<Record<string, unknown>>): string {
	const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 32)
	return `job:${slug}:${digest}`
}

/**
 * @description Reserves a job's cost for the account, then queues it with the reservation in its
 * input. A repeated key replays the first reservation and queues nothing; a queue that fails
 * releases the reservation.
 */
export async function queueBilled(
	payload: Payload,
	catalog: BillingCatalog,
	job: BilledJob,
): Promise<Result<QueuedJob, QueueError>> {
	const account = await accountById(payload, job.account)
	if (account === undefined) {
		return err({ code: 'NO_BILLING_ACCOUNT', message: 'That account does not exist.' })
	}
	const slug = 'task' in job ? job.task : job.workflow
	const held = await debit(payload, catalog, {
		account,
		key: job.key ?? jobKey(slug, job.input),
		meter: job.meter,
		quantity: job.quantity ?? 1,
		reserve: true,
		ttlMinutes: job.ttlMinutes,
		onFailure: job.onFailure,
		overageBilling: false,
	})
	if (!held.ok) {
		return held
	}
	const { reservation } = held.value
	invariant(reservation !== undefined, 'A reserved debit names its reservation.')
	if (held.value.replayed) {
		return ok({ reservation, replayed: true })
	}
	const input = { ...job.input, [RESERVATION_INPUT]: reservation }
	try {
		const queued = await payload.jobs.queue({
			...('task' in job ? { task: job.task } : { workflow: job.workflow }),
			input,
			// The caller authorized the account; billing queues as server code.
			overrideAccess: true,
			...(job.queue === undefined ? {} : { queue: job.queue }),
		})
		return ok({ reservation, job: queued.id, replayed: false })
	} catch (error) {
		await endReservation(payload, catalog, { reservation, ending: { kind: 'release' } })
		throw error
	}
}

/**
 * @description How many times a job has been tried; Payload 3 types the count as optional, Payload
 * 4 does not.
 */
const triedOf = (job: { readonly totalTried?: number | undefined }) => job.totalTried ?? 0

/** @description How many times a retries setting lets a job retry. */
function retriesOf(retries: TaskConfig['retries']): number | undefined {
	if (retries === undefined) {
		return undefined
	}
	return typeof retries === 'number' ? retries : retries.attempts
}

/**
 * @description Extends the job's reservation as an attempt starts.
 *
 * @throws { Error } When the reservation is gone or ended, so the work does not run unpaid.
 */
async function started(
	req: PayloadRequest,
	catalog: BillingCatalog,
	reservation: string,
	options: BilledOptions,
): Promise<void> {
	const current = await reservationOf(req.payload, catalog, reservation)
	const meter = current?.meter === undefined ? undefined : catalog.meters[current.meter]
	const extended = await extendReservation(req.payload, catalog, {
		reservation,
		ttlMinutes: options.ttlMinutes ?? meter?.reservation?.ttlMinutes ?? 10,
	})
	if (!extended.ok) {
		throw new Error(`The job's billing reservation cannot be used: ${extended.error.message}`)
	}
}

/**
 * @description Runs one attempt of billed work: extends the reservation, runs it, captures on
 * success, and on the final failure fails the reservation under its policy.
 */
async function attempt<T>(
	catalog: BillingCatalog,
	args: { readonly req: PayloadRequest; readonly reservation: string; readonly final: boolean },
	options: BilledOptions,
	work: () => Promise<T>,
): Promise<T> {
	const { req, reservation } = args
	await started(req, catalog, reservation, options)
	let result: T
	try {
		result = await work()
	} catch (error) {
		if (args.final) {
			await endReservation(req.payload, catalog, { reservation, ending: { kind: 'fail' } })
		}
		throw error
	}
	const captured = await endReservation(req.payload, catalog, {
		reservation,
		ending: { kind: 'capture' },
	})
	if (!captured.ok) {
		// The work is done; rerunning it would not change what billing kept.
		req.payload.logger.error({ reservation, msg: `Capture failed: ${captured.error.message}` })
	}
	return result
}

/** @description A task's input and output shapes, as Payload's `TaskConfig` takes them. */
export interface TaskShapes {
	readonly input: object
	readonly output: object
}

/**
 * @description A task whose work a queued reservation pays for: queue it with `queueBilled`. Each
 * attempt extends the reservation, success captures it, and the attempt after the last retry fails
 * it under its policy.
 *
 * @throws { InvariantError } When the task's handler is a file path, which billing cannot wrap.
 */
export function billedTask<IO extends TaskShapes>(
	catalog: BillingCatalog,
	config: TaskConfig<IO>,
	options: BilledOptions = {},
): TaskConfig<IO> {
	const { handler } = config
	invariant(typeof handler === 'function', `Billed task ${config.slug} needs a handler function.`)
	const retries = retriesOf(config.retries) ?? 0
	return {
		...config,
		inputSchema: [...(config.inputSchema ?? []), reservationField],
		handler: async (args) => {
			const { [RESERVATION_INPUT]: reservation } = reservationInput.parse(args.input)
			const final = triedOf(args.job) >= retries
			return attempt(catalog, { req: args.req, reservation, final }, options, async () =>
				handler(args),
			)
		},
	}
}

/**
 * @description A workflow whose work a queued reservation pays for: queue it with `queueBilled`.
 * Each run extends the reservation and a finished run captures it. With its own `retries`, the run
 * after the last retry fails it; without, Payload's task retries decide, and the reservation lapses
 * when no run finishes.
 *
 * @throws { InvariantError } When the workflow's handler is a file path or JSON, which billing
 *   cannot wrap.
 */
export function billedWorkflow<I extends object>(
	catalog: BillingCatalog,
	config: WorkflowConfig<I>,
	options: BilledOptions = {},
): WorkflowConfig<I> {
	const { handler } = config
	invariant(
		typeof handler === 'function',
		`Billed workflow ${config.slug} needs a handler function.`,
	)
	const retries = retriesOf(config.retries)
	return {
		...config,
		inputSchema: [...(config.inputSchema ?? []), reservationField],
		handler: async (args) => {
			const { [RESERVATION_INPUT]: reservation } = reservationInput.parse(args.job.input)
			const final = retries !== undefined && triedOf(args.job) >= retries
			await attempt(catalog, { req: args.req, reservation, final }, options, async () => {
				await handler(args)
			})
		},
	}
}
