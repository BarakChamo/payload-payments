/**
 * @description The dev app's signed-in staff user and its demo customer, created on first boot.
 * Local development only: never reuse these outside the dev database.
 */

/** @description The staff user the admin signs in as. */
export const devUser = { email: 'dev@payloadcms.com', name: 'Dev staff', password: 'test' }

/** @description A customer who buys credits in the demo. */
export const devCustomer = {
	email: 'customer@example.com',
	name: 'Demo customer',
	password: 'test',
}
