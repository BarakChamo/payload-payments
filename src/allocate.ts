/**
 * @description How one debit is paid for. A meter debit is priced first: the meter's own allowance
 * for the period covers what it can and the rest costs credits. Any cost, priced by a meter or by
 * the product, is then paid from the period's credits, then from lots in spend order, and a meter
 * that bills overage bills what is left. Pure: the caller reads the ledger and writes the result.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'

import { CREDITS } from './catalog.js'
import type { BillingCatalog } from './catalog.js'
import { roundCredits } from './credits.js'
import type { Draw, Lot } from './ledger-types.js'
import { drawFrom } from './lots.js'

/** @description What an account has already used in the current period. */
export interface PeriodUsage {
	/** @description Units drawn from each meter's own allowance. */
	readonly included: Readonly<Partial<Record<string, number>>>
	/** @description Credits drawn from the period's credit grant. */
	readonly credits: number
}

/** @description What a cost can be paid from. */
export interface Funds {
	/** @description The period's credit grant, when it differs from the plan's (confirmed changes). */
	readonly creditGrant?: number | undefined
	readonly plan: string
	readonly used: PeriodUsage
	/** @description Spendable lots, already in spend order. */
	readonly lots: readonly Pick<Lot, 'id' | 'remaining'>[]
}

/** @description One meter debit's request. */
export interface AllocationRequest extends Funds {
	readonly meter: string
	readonly quantity: number
	/** @description False when the account has no Stripe customer to bill, which disables overage. */
	readonly canBillOverage: boolean
}

/** @description How a cost was paid from credits; every field is non-negative. */
export interface Payment {
	readonly periodCredits: number
	/** @description Credits drawn from lots, the sum of `draws`. */
	readonly purchasedCredits: number
	readonly draws: readonly Draw[]
}

/** @description How a meter debit was paid; every field is non-negative. */
export interface Allocation extends Payment {
	/** @description Units covered by the meter's own allowance. */
	readonly included: number
	/** @description Units billed afterwards through the meter's Stripe price. */
	readonly overage: number
}

/** @description The account cannot pay and the meter does not bill overage. */
export interface InsufficientCredits {
	readonly code: 'INSUFFICIENT_CREDITS'
	readonly message: string
	/** @description Credits the debit needed beyond its allowance. */
	readonly required: number
	readonly available: number
}

/** @description A meter's cost for a quantity: units its allowance covers and credits for the rest. */
export function price(
	catalog: BillingCatalog,
	request: Pick<AllocationRequest, 'plan' | 'meter' | 'quantity' | 'used'>,
): { readonly included: number; readonly cost: number } | undefined {
	const plan = catalog.plans[request.plan] ?? catalog.plans[catalog.freePlan]
	const meter = catalog.meters[request.meter]
	if (plan === undefined || meter === undefined) {
		return undefined
	}
	const allowance = plan.grants[request.meter] ?? 0
	const included = Math.min(
		request.quantity,
		Math.max(0, allowance - (request.used.included[request.meter] ?? 0)),
	)
	return {
		included,
		cost: roundCredits(catalog, (request.quantity - included) * meter.credits, 'up'),
	}
}

/** @description Period credits left to spend. */
function periodLeft(catalog: BillingCatalog, funds: Funds): number {
	const plan = catalog.plans[funds.plan] ?? catalog.plans[catalog.freePlan]
	return Math.max(0, (funds.creditGrant ?? plan?.grants[CREDITS] ?? 0) - funds.used.credits)
}

/** @description Credits the account can spend now: what the period has left plus its lots. */
export function available(catalog: BillingCatalog, funds: Funds): number {
	return roundCredits(
		catalog,
		periodLeft(catalog, funds) +
			funds.lots.reduce((sum, lot) => sum + Math.max(0, lot.remaining), 0),
	)
}

/**
 * @description Pays a cost from period credits, then lots in order. The `short` part is what neither
 * covers; the caller refuses the debit or bills it as overage.
 */
export function pay(
	catalog: BillingCatalog,
	funds: Funds,
	cost: number,
): Payment & { readonly short: number } {
	const periodCredits = roundCredits(catalog, Math.min(cost, periodLeft(catalog, funds)))
	const drawn = drawFrom(catalog, funds.lots, roundCredits(catalog, cost - periodCredits))
	const purchasedCredits = roundCredits(
		catalog,
		drawn.draws.reduce((sum, draw) => sum + draw.credits, 0),
	)
	return { periodCredits, purchasedCredits, draws: drawn.draws, short: drawn.short }
}

/** @description Pays a cost the product priced itself; it never touches meter allowances or overage. */
export function allocateCredits(
	catalog: BillingCatalog,
	funds: Funds,
	credits: number,
): Result<Payment, InsufficientCredits> {
	const cost = roundCredits(catalog, credits, 'up')
	const { short, ...payment } = pay(catalog, funds, cost)
	if (short > 0) {
		return err({
			available: available(catalog, funds),
			code: 'INSUFFICIENT_CREDITS',
			message: `Not enough credits: ${String(cost)} needed.`,
			required: cost,
		})
	}
	return ok(payment)
}

/** @description Runs the waterfall for one meter debit against a catalog. */
export function allocate(
	catalog: BillingCatalog,
	request: AllocationRequest,
): Result<Allocation, InsufficientCredits> {
	const priced = price(catalog, request)
	const meter = catalog.meters[request.meter]
	if (priced === undefined || meter === undefined) {
		return err({
			available: 0,
			code: 'INSUFFICIENT_CREDITS',
			message: `Unknown meter ${request.meter}.`,
			required: 0,
		})
	}
	const { short, ...payment } = pay(catalog, request, priced.cost)
	if (short > 0 && (meter.overage === undefined || !request.canBillOverage)) {
		return err({
			available: available(catalog, request),
			code: 'INSUFFICIENT_CREDITS',
			message: `Not enough credits for ${String(request.quantity)} ${meter.unit}.`,
			required: priced.cost,
		})
	}
	return ok({
		...payment,
		included: priced.included,
		// Overage is metered units, not credits, so it keeps six places even with whole credits.
		overage: short > 0 ? Math.round((short / meter.credits) * 1e6) / 1e6 : 0,
	})
}
