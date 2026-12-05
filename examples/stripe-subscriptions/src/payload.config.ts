/**
 * @description The Stripe example deployed. The host is a real one: the users and personal accounts
 * from `examples/credits-and-meters`, with Payload's own auth. Billing gets Stripe's gateway and
 * subscription provider, and Postgres keeps the records. In Stripe, register
 * `https://<APP_HOST>/api/billing/providers/stripe/webhook` for `checkout.session.*`,
 * `customer.subscription.*`, `subscription_schedule.*`, `invoice.paid`, `refund.*` and
 * `charge.dispute.*`, then run `sync.ts`.
 */

import { postgresAdapter } from '@payloadcms/db-postgres'
import { buildConfig } from 'payload'
import { billingPlugin } from 'payload-payments/plugin'

import { access, accounts } from '../../credits-and-meters/src/accounts.js'
import { Accounts, Users } from '../../credits-and-meters/src/collections.js'
import { catalog } from './catalog.js'
import { stripeOptions } from './config.js'

/** @description An environment variable the deployment must set. */
function required(name: string): string {
	const value = process.env[name]
	if (value === undefined || value === '') {
		throw new Error(`Set ${name} to run the Stripe example.`)
	}
	return value
}

const stripe = stripeOptions({
	secretKey: required('STRIPE_SECRET_KEY'),
	webhookSecret: required('STRIPE_WEBHOOK_SECRET'),
})
const database = postgresAdapter({ pool: { connectionString: required('DATABASE_URL') } })

export default buildConfig({
	admin: { user: Users.slug },
	collections: [Users, Accounts],
	db: database,
	plugins: [
		billingPlugin({
			catalog,
			accounts,
			access,
			hosts: [required('APP_HOST')],
			...stripe,
			// Payments whose notice never came are settled by a scheduler calling
			// `/api/billing/payments/reconcile` with this bearer secret.
			reconcile: { secret: required('CRON_SECRET') },
			// An early fraud warning freezes the pack it names until staff release or refund it.
			fraudWarnings: 'hold',
		}),
	],
	secret: required('PAYLOAD_SECRET'),
})
