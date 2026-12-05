/**
 * @description Billed Payload jobs against a real in-memory Payload: queueing reserves the job's
 * cost and refuses an account that cannot pay; a billed task or workflow captures the reservation
 * when it succeeds and fails it after its last retry, not before.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { bootCredits, catalog } from './credits-test-support.js'
import type { CreditsHarness } from './credits-test-support.js'
import { billedTask, billedWorkflow, queueBilled } from './jobs.js'

/** @description Inputs the flaky task fails for, and how often it has tried each. */
const tries = new Map<string, number>()

const renderTask = billedTask(catalog, {
	slug: 'render',
	inputSchema: [{ name: 'job', type: 'text', required: true }],
	handler: async () => ({ output: {} }),
})
const flakyTask = billedTask(catalog, {
	slug: 'flaky',
	retries: 1,
	inputSchema: [{ name: 'job', type: 'text', required: true }],
	handler: async ({ input }) => {
		const job = z.object({ job: z.string() }).parse(input).job
		tries.set(job, (tries.get(job) ?? 0) + 1)
		throw new Error('The render farm is down.')
	},
})
const renderFlow = billedWorkflow(catalog, {
	slug: 'renderFlow',
	inputSchema: [{ name: 'job', type: 'text', required: true }],
	handler: async () => {},
})

let harness: CreditsHarness

beforeAll(async () => {
	harness = await bootCredits(undefined, {
		host: { jobs: { tasks: [renderTask, flakyTask], workflows: [renderFlow] } },
	})
})

afterAll(async () => {
	await harness.payload.destroy()
})

/** @description A person with 120 coins. */
async function payer(name: string) {
	const buyer = await harness.person(name)
	await harness.recordPack(buyer.account)
	return buyer
}

/** @description The reservation's status and units kept. */
async function standing(reservation: string) {
	const read = await harness.call(`/billing/reservations/${reservation}`, {
		headers: harness.service.headers,
	})
	return [read.body['status'], read.body['capturedQuantity']]
}

const queued = (result: Awaited<ReturnType<typeof queueBilled>>) => {
	if (!result.ok) {
		throw new Error(result.error.message)
	}
	return result.value
}

describe('queueBilled', () => {
	it('should reserve the job’s cost and capture it when the task succeeds', async () => {
		// Given: a person with 120 coins
		const buyer = await payer('ada')
		// When: three renders are queued for them and the queue runs
		const job = queued(
			await queueBilled(harness.payload, catalog, {
				task: 'render',
				account: buyer.account,
				meter: 'render',
				quantity: 3,
				input: { job: 'a1' },
			}),
		)
		const held = await standing(job.reservation)
		await harness.payload.jobs.run({ overrideAccess: true })
		// Then: the cost was held at queue time and captured when the task finished
		expect([held, await standing(job.reservation)]).toStrictEqual([
			['held', 0],
			['captured', 3],
		])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 117 })
	})

	it('should refuse to queue work the account cannot pay for', async () => {
		// Given: a person with no coins
		const broke = await harness.person('bea')
		// When: a render is queued for them
		const refused = await queueBilled(harness.payload, catalog, {
			task: 'render',
			account: broke.account,
			meter: 'render',
			input: { job: 'b1' },
		})
		// Then: it is refused, and no job waits
		const waiting = await harness.payload.count({
			collection: 'payload-jobs',
			overrideAccess: true,
			where: { 'input.job': { equals: 'b1' } },
		})
		expect(refused).toMatchObject({ ok: false, error: { code: 'INSUFFICIENT_CREDITS' } })
		expect(waiting.totalDocs).toBe(0)
	})

	it('should replay a job queued twice with the same input', async () => {
		// Given: a person with 120 coins
		const buyer = await payer('cy')
		const job = { task: 'render', account: buyer.account, meter: 'render', input: { job: 'c1' } }
		// When: the same render is queued twice
		const first = queued(await queueBilled(harness.payload, catalog, job))
		const again = queued(await queueBilled(harness.payload, catalog, job))
		// Then: the second replays the first's reservation and queues nothing
		expect([again.reservation, again.replayed, again.job]).toStrictEqual([
			first.reservation,
			true,
			undefined,
		])
	})
})

describe('billedTask', () => {
	it('should fail the reservation after the last retry, not before', async () => {
		// Given: a person with 120 coins, and two renders queued on a task that always fails, retried once
		const buyer = await payer('dee')
		const job = queued(
			await queueBilled(harness.payload, catalog, {
				task: 'flaky',
				account: buyer.account,
				meter: 'render',
				quantity: 2,
				input: { job: 'd1' },
			}),
		)
		// When: the queue runs twice
		await harness.payload.jobs.run({ overrideAccess: true })
		const afterFirst = await standing(job.reservation)
		await harness.payload.jobs.run({ overrideAccess: true })
		// Then: the first failure keeps it held, and the second, the last, releases it
		expect([tries.get('d1'), afterFirst, await standing(job.reservation)]).toStrictEqual([
			2,
			['held', 0],
			['released', 0],
		])
		await expect(buyer.current()).resolves.toMatchObject({ purchased: 120 })
	})
})

describe('billedWorkflow', () => {
	it('should capture the reservation when the workflow finishes', async () => {
		// Given: a person with 120 coins
		const buyer = await payer('eve')
		// When: a render workflow is queued for them and the queue runs
		const job = queued(
			await queueBilled(harness.payload, catalog, {
				workflow: 'renderFlow',
				account: buyer.account,
				meter: 'render',
				input: { job: 'e1' },
			}),
		)
		await harness.payload.jobs.run({ overrideAccess: true })
		// Then: it is captured
		await expect(standing(job.reservation)).resolves.toStrictEqual(['captured', 1])
	})
})
