/**
 * @description The example deployed on MongoDB. Billing's collections, relationships and queries
 * are the same on MongoDB, Postgres and SQLite; only the adapter changes.
 */

import { mongooseAdapter } from '@payloadcms/db-mongodb'

import { teamsExampleConfig } from './config.js'

const url = process.env['DATABASE_URL']
if (url === undefined || url === '') {
	throw new Error('Set DATABASE_URL to run the accounts example.')
}

export default teamsExampleConfig(mongooseAdapter({ url }))
