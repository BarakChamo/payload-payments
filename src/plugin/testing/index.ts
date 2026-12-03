/**
 * @description Testing billing apart from any product: a minimal Payload host with the plugin over
 * test accounts and access ports (users sign in by the `x-test-user` header), and
 * `testSubscriptions`, a deterministic subscription provider driven by signed notices. Payment
 * gateways are tested with `payload-payments/gateway/testing`. A product may
 * use them to test its own billing integration.
 *
 * @example
 * 	const payload = await getPayload({
 * 		config: await testHostConfig({
 * 			catalog,
 * 			db: sqliteAdapter({ client: { url: ':memory:' } }),
 * 		}),
 * 	})
 */

export { ACCOUNT_HEADER, USER_HEADER, testAccounts } from './accounts.js'
export { testAccess, testHostConfig } from './host.js'
export type { TestHostOptions } from './host.js'
export { TEST_SUBSCRIPTIONS, testSubscriptions } from './subscriptions.js'
export type { TestSubscriptions, TestUsage } from './subscriptions.js'
