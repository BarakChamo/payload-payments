/**
 * @description Throwaway databases for the integration suites, chosen by `TEST_DB` (`sqlite` by
 * default, `postgres` or `mongodb`), with no containers: SQLite in a temp file, real Postgres
 * binaries from `embedded-postgres`, and a single-node MongoDB replica set (so transactions run)
 * from `mongodb-memory-server`.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import type { DatabaseAdapterObj } from 'payload'
import { z } from 'zod'

/** @description A database the suites run on. */
export type TestDB = 'mongodb' | 'postgres' | 'sqlite'

/** @description The database `TEST_DB` selects. */
export function testDB(): TestDB {
	const value = (process.env['TEST_DB'] ?? 'sqlite').toLowerCase()
	if (value === 'mongodb' || value === 'mongo') {
		return 'mongodb'
	}
	return value === 'postgres' || value === 'pg' ? 'postgres' : 'sqlite'
}

/**
 * @description Whether this run is Payload 3 on MongoDB, where a staff ledger adjustment right after a
 * refused one fails in the adapter with a transaction-number mismatch (TESTING.md). The Payload 3
 * matrix script sets `PAYLOAD_MAJOR=3`.
 */
export function payload3OnMongo(): boolean {
	return process.env['PAYLOAD_MAJOR'] === '3' && testDB() === 'mongodb'
}

/** @description A free local port. */
async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer()
		server.listen(0, '127.0.0.1', () => {
			const address = server.address()
			const port = typeof address === 'object' && address !== null ? address.port : 0
			server.close(() => {
				resolve(port)
			})
		})
		server.on('error', reject)
	})
}

/** @description How long a destroyed boot's pool may take to close its connections. */
const DRAIN_STEPS = 50
const DRAIN_STEP_MS = 100

const openRows = z.array(z.object({ open: z.number().optional() }))

/** @description The part of `embedded-postgres` that opens an admin connection. */
interface AdminConnector {
	readonly getPgClient: () => {
		connect: () => Promise<unknown>
		query: (sql: string) => Promise<{ rows: unknown[] }>
		end: () => Promise<void>
	}
}

/**
 * @description Waits until the server has no other client connections, so stopping it terminates
 * nothing. A connection its pool has ended can still be closing; stopping under it raises an
 * unhandled admin-shutdown error (57P01) from that connection.
 */
async function untilDisconnected(server: AdminConnector): Promise<void> {
	const admin = server.getPgClient()
	await admin.connect()
	try {
		for (let step = 0; step < DRAIN_STEPS; step += 1) {
			const { rows } = await admin.query(
				"select count(*)::int as open from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid()",
			)
			const [row] = openRows.parse(rows)
			if ((row?.open ?? 0) === 0) {
				return
			}
			await sleep(DRAIN_STEP_MS)
		}
	} finally {
		await admin.end()
	}
}

/** @description A Postgres adapter's connection pool, when the adapter has one. */
interface PooledAdapter {
	readonly pool?: {
		readonly ended?: boolean
		readonly totalCount?: number
		readonly end: () => Promise<void>
	}
}

/** @description A database adapter for the selected database, and how to remove it afterwards. */
export interface TestDatabase {
	readonly adapter: DatabaseAdapterObj
	readonly cleanup: () => Promise<void>
	readonly kind: TestDB
}

/** @description Starts a throwaway database of the given kind. */
export async function createTestDatabase(kind: TestDB = testDB()): Promise<TestDatabase> {
	const dir = mkdtempSync(path.join(tmpdir(), `payload-payments-${kind}-`))
	const removeDir = () => {
		rmSync(dir, { force: true, recursive: true })
	}
	if (kind === 'mongodb') {
		const { MongoMemoryReplSet } = await import('mongodb-memory-server')
		const { mongooseAdapter } = await import('@payloadcms/db-mongodb')
		const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, dbName: 'payments' } })
		return {
			adapter: mongooseAdapter({ ensureIndexes: true, url: replSet.getUri('payments') }),
			cleanup: async () => {
				await replSet.stop()
				removeDir()
			},
			kind,
		}
	}
	if (kind === 'postgres') {
		const { default: EmbeddedPostgres } = await import('embedded-postgres')
		const { postgresAdapter } = await import('@payloadcms/db-postgres')
		const port = await freePort()
		const pg = new EmbeddedPostgres({
			databaseDir: path.join(dir, 'data'),
			onError: () => {
				// Silenced: the suites read no server logs
			},
			onLog: () => {
				// Silenced: the suites read no server logs
			},
			password: 'postgres',
			persistent: false,
			port,
			user: 'postgres',
		})
		await pg.initialise()
		await pg.start()
		await pg.createDatabase('payments')
		return {
			adapter: postgresAdapter({
				pool: {
					connectionString: `postgres://postgres:postgres@127.0.0.1:${String(port)}/payments`,
				},
				push: true,
			}),
			cleanup: async () => {
				await untilDisconnected(pg)
				await pg.stop()
				removeDir()
			},
			kind,
		}
	}
	const { sqliteAdapter } = await import('@payloadcms/db-sqlite')
	return {
		adapter: sqliteAdapter({ client: { url: `file:${path.join(dir, 'test.db')}` }, push: true }),
		cleanup: async () => {
			removeDir()
		},
		kind,
	}
}

/** @description Whether `db` is an object, which may carry a connection pool. */
const isPooled = (db: unknown): db is PooledAdapter => typeof db === 'object' && db !== null

/**
 * @description Closes a destroyed boot's Postgres connections before its server stops. Payload 3's
 * `destroy` leaves the pool open, and Payload 4's ends it without waiting; stopping the server
 * under a live connection raises an unhandled admin-shutdown error (57P01) from that connection.
 */
export async function releaseConnections(db: unknown): Promise<void> {
	if (!isPooled(db) || db.pool === undefined) {
		return
	}
	const { pool } = db
	if (pool.ended !== true) {
		await pool.end()
		return
	}
	for (let step = 0; step < DRAIN_STEPS && (pool.totalCount ?? 0) > 0; step += 1) {
		await sleep(DRAIN_STEP_MS)
	}
}
