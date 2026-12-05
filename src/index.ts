/**
 * @description The billing model, independent of storage and of Stripe: the catalog a
 * product declares, the credit packs admins manage, how a debit is priced and paid, how the ledger
 * folds into lots and balances, reversals, currency quotes and the allowance period.
 */

export { allocate, allocateCredits, available, pay, price } from './allocate.js'
export type {
	Allocation,
	AllocationRequest,
	Funds,
	InsufficientCredits,
	Payment,
	PeriodUsage,
} from './allocate.js'
export {
	ACCOUNT_TYPES,
	BUILT_IN_REASONS,
	CREDITS,
	DEFAULT_CREDIT_TYPE,
	defineBilling,
	keysOf,
	planAccounts,
	roundCredits,
} from './catalog.js'
export type {
	BillingCatalog,
	CatalogInput,
	CodeCreditPackInput,
	AccountType,
	ConversionInput,
	CreditPack,
	CreditTypeInput,
	MeterInput,
	OfferInput,
	PlanInput,
	ReversalPolicy,
	ReversalsInput,
} from './catalog.js'
export { applyEntry, project } from './ledger.js'
export { EMPTY_BALANCE, dayOf, lotId } from './ledger-types.js'
export type {
	BalanceState,
	Draw,
	EntryKind,
	FailurePolicy,
	Hold,
	IssuedLot,
	LedgerEntry,
	Lot,
	PeriodTotals,
} from './ledger-types.js'
export { balanceStateSchema, failurePolicySchema, foldFingerprint } from './ledger-schema.js'
export { balancesByType, drawFrom, dueExpiries, issueLots, spendableLots } from './lots.js'
export type { TypeBalance } from './lots.js'
export { releaseEntry, reversalOf, withReleased } from './reversal.js'
export {
	MAX_RESERVATION_MINUTES,
	RESERVATION_MINUTES,
	extensionEntry,
	holdExpired,
	holdExpiresAt,
	keptOnFailure,
	outcomeEntry,
	reservationTerms,
	withSettled,
} from './reservations.js'
export type { InvalidReservation, OutcomeCatalog } from './reservations.js'
export type { Reversal } from './reversal.js'
export {
	currencyCode,
	minorDigits,
	needsRate,
	normalizeCurrency,
	quotePack,
	refundFraction,
} from './money.js'
export type { Quote, QuoteError, Rate } from './money.js'
export { parseCreditPack } from './packs.js'
export type { CreditPackInput, PackError } from './packs.js'
export { currentPeriod } from './period.js'
export type { Period } from './period.js'

export { actionAccess } from './access.js'

export { windowGrant } from './grants.js'

export { planTransition } from './transitions.js'
