/**
 * @description The example deployed: Postgres for the records, and Stripe as the gateway that sells
 * credit packs. Billing listens for Stripe's notices at `/api/billing/providers/stripe/webhook`;
 * register that URL in Stripe and set the secrets below in the environment.
 */

import { postgresAdapter } from '@payloadcms/db-postgres'
import { stripeBilling } from 'payload-payments/stripe'

import { catalog } from './catalog.js'
import { creditsExampleConfig } from './config.js'

/** @description An environment variable the deployment must set. */
function required(name: string): string {
	const value = process.env[name]
	if (value === undefined || value === '') {
		throw new Error(`Set ${name} to run the credits example.`)
	}
	return value
}

const stripe = stripeBilling(catalog, {
	secretKey: required('STRIPE_SECRET_KEY'),
	webhookSecret: required('STRIPE_WEBHOOK_SECRET'),
})

export default creditsExampleConfig({
	db: postgresAdapter({ pool: { connectionString: required('DATABASE_URL') } }),
	payments: [stripe.payments],
	hosts: [required('APP_HOST')],
	secret: required('PAYLOAD_SECRET'),
})
