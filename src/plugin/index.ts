/**
 * @description The billing Payload plugin's server API. `billingPlugin` installs billing into a host
 * config over the host's accounts and access ports; `createAccountAccess` is what product code uses
 * to read an account's plan and features, spend and credit, sell packs and offers, and take
 * payments; `captureReservation` settles a held debit inside a product write. Payment and
 * subscription providers are written against the provider types and operations here; Stripe's is
 * `payload-payments/stripe`, and the isolated test host is `./plugin/testing`.
 *
 * @example
 * 	plugins: [billingPlugin({ catalog, accounts, access, hosts: ['app.example.com'] })]
 */

export { billingPlugin } from './plugin.js'
export type { BillingCollectionOptions, BillingPluginOptions } from './plugin.js'
export type { ChargeData, CollectionCharge } from './charges.js'
export { accountRenamed, roleAccess } from './ports.js'
export type { ReconcileOptions } from './endpoint-support.js'
export type { FraudWarnings } from './payment-reviews.js'
export type {
	Account,
	AccountMembership,
	BillingAccess,
	BillingAccounts,
	BillingRule,
	BillingSession,
	BillingUser,
} from './ports.js'
export { DEFAULT_SLUGS } from './slugs.js'
export type { BillingCollection, BillingSlugs } from './slugs.js'
export { createAccountAccess } from './product-access.js'
export { fixedRates } from './rates.js'
export type {
	CreditBalance,
	DebitError,
	DebitResult,
	IssueError,
	NoBillingAccount,
	OfferError,
	OfferPurchase,
	PaymentOperations,
	PaymentRecord,
	PaymentRequest,
	ProductCommerce,
	RateSource,
	UnknownPack,
} from './product-access.js'
export { captureReservation } from './reservations.js'
export type { Reservation, ReservationError, ReservationStatus } from './reservations.js'
export { requireFeature, requireMeter, requirePlan, withBilling } from './gates.js'
export { RESERVATION_INPUT, billedTask, billedWorkflow } from './jobs.js'
export type { BilledJob, BilledOptions, QueueError, QueuedJob, TaskShapes } from './jobs.js'
export type {
	AccountRead,
	BillingCall,
	BillingGate,
	GateRefusal,
	GateRefusalCode,
} from './gates.js'
export { planOf } from './subscription.js'
export type { PlanState } from './subscription.js'
export { accountEntitlements } from './access-grants.js'
export { ChangeUnavailableError } from './quote.js'
export type {
	ChangeInput,
	ChangeOutcome,
	ChangePrice,
	PlanChange,
	PlanChanges,
	SubscriptionProvider,
} from './subscription-provider.js'
export {
	LIVE_STATUSES,
	recordSubscription,
	subscriptionByReference,
	subscriptionOf,
} from './subscription-records.js'
export type { SubscriptionRecord, SubscriptionStatus } from './subscription-records.js'
export { accountOfCustomer, customerRefOf, saveCustomerRef } from './customers.js'
export { recordPaidPeriod } from './paid-periods.js'
export type { PaidPeriod } from './paid-periods.js'
