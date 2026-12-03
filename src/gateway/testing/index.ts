/**
 * @description Testing payment gateways: the contract suite every gateway adapter runs against its
 * own recorded provider answers, and a deterministic test gateway that passes it.
 *
 * @example
 * 	describeGatewayContract('paystack', () => ({ gateway, checkout, arrange, notices }))
 */

export { describeGatewayContract } from './contract-suite.js'
export type { GatewayFixture } from './contract-suite.js'
export { TEST_SIGNATURE_HEADER, testGateway } from './test-gateway.js'
export type { TestGateway, TestGatewayOptions } from './test-gateway.js'
