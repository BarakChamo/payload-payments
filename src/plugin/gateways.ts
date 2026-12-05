/**
 * @description The one adapter between billing and every payment gateway. It starts a gateway's
 * checkout for a pending payment, and settles payments by asking the gateway what happened (a
 * lookup), never by trusting a notice: from a notice, or from a reconcile run for payments whose
 * notice never came. Refund and dispute notices, which the gateway verified, reverse or freeze a
 * payment once per refund or dispute state, and a fraud warning can flag or freeze it for review.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import type { GatewayError, NoticeHint, PaymentGateway } from '../gateway/index.js'
import type { BillingCatalog } from '../index.js'
import type { Account } from './accounts.js'
import { customerRefOf, saveCustomerRef } from './customers.js'
import {
	paymentByCheckoutRef,
	paymentByProviderRef,
	paymentByReference,
	pendingCheckouts,
	setPayment,
} from './payment-records.js'
import type { PaymentError, PaymentRecord } from './payment-records.js'
import type { FraudWarnings } from './payment-reviews.js'
import { lateAfter, paymentOperations } from './payments.js'

/** @description What settling a payment did. */
type Settlement = 'confirmed' | 'failed' | 'unchanged'

/** @description Why a payment could not be settled now. */
export type SettleError = GatewayError | PaymentError

/** @description Starts the gateway's checkout for a pending payment and keeps its checkout id. */
export async function startGatewayCheckout(
	payload: Payload,
	gateway: PaymentGateway,
	input: {
		readonly payment: PaymentRecord
		readonly account: Account
		readonly returnUrl: string
		readonly noticeUrl: string
	},
): Promise<Result<{ readonly url: string }, GatewayError>> {
	const { payment, account } = input
	const customer = await customerRefOf(payload, gateway.provider, account.id)
	const started = await gateway.startCheckout({
		reference: payment.reference,
		amount: payment.amount,
		currency: payment.currency,
		description: payment.label,
		customer: { id: account.id, name: account.name, reference: customer },
		returnUrl: input.returnUrl,
		noticeUrl: input.noticeUrl,
		expiresAt: payment.quoteExpiresAt,
	})
	if (!started.ok) {
		return started
	}
	await setPayment(payload, payment, { checkoutRef: started.value.checkoutRef })
	const created = started.value.customerRef
	if (customer === undefined && created !== undefined) {
		await saveCustomerRef(payload, gateway.provider, account.id, created)
	}
	return ok({ url: started.value.redirectUrl })
}

/**
 * @description Asks the gateway what happened to a payment and records it: a paid payment is
 * confirmed with what the gateway says it charged, a failed one is failed, and one still open well
 * after its quote closed is failed. A paid payment confirmation refuses (another amount, or paid
 * too late) is failed and logged for an operator to refund. Every attempt is stamped, so reconcile
 * asks about others next.
 */
async function settle(
	payload: Payload,
	catalog: BillingCatalog,
	gateway: PaymentGateway,
	payment: PaymentRecord,
	now = new Date(),
): Promise<Result<Settlement, SettleError>> {
	const answered = await gateway.lookup({
		reference: payment.reference,
		checkoutRef: payment.checkoutRef,
	})
	await setPayment(payload, payment, { lastCheckedAt: now.toISOString() })
	if (!answered.ok) {
		return answered
	}
	const outcome = answered.value
	const operations = paymentOperations(catalog)
	if (outcome.status === 'paid') {
		const confirmed = await operations.confirm(payload, {
			reference: payment.reference,
			provider: gateway.provider,
			providerRef: outcome.providerRef,
			amount: outcome.amount,
			currency: outcome.currency,
			paidAt: outcome.paidAt,
		})
		if (confirmed.ok) {
			return ok('confirmed')
		}
		if (confirmed.error.code !== 'PAYMENT_MISMATCH' && confirmed.error.code !== 'PAYMENT_LATE') {
			return confirmed
		}
		// The money was taken but grants nothing: close the payment for an operator to refund.
		payload.logger.error({
			code: confirmed.error.code,
			payment: payment.reference,
			provider: gateway.provider,
			msg: 'Paid payment refused; refund it at the provider',
		})
		const closed = await operations.fail(payload, payment.reference)
		return closed.ok ? ok('failed') : closed
	}
	if (outcome.status === 'failed' || now > lateAfter(payment)) {
		const failed = await operations.fail(payload, payment.reference)
		return failed.ok ? ok('failed') : failed
	}
	return ok('unchanged')
}

/** @description The payment a payment notice names, if billing created it for this gateway. */
async function noticedPayment(
	payload: Payload,
	gateway: PaymentGateway,
	hint: Extract<NoticeHint, { kind: 'payment' }>,
): Promise<PaymentRecord | undefined> {
	const byReference =
		hint.reference === undefined ? undefined : await paymentByReference(payload, hint.reference)
	const found =
		byReference ??
		(hint.checkoutRef === undefined
			? undefined
			: await paymentByCheckoutRef(payload, gateway.provider, hint.checkoutRef))
	return found?.provider === gateway.provider ? found : undefined
}

/** @description What a notice did, for the webhook to answer and log. */
export type NoticeOutcome = Settlement | 'reversed' | 'disputed' | 'reviewed' | 'ignored'

/**
 * @description Tells an operator about a refund or dispute of money billing did not take, such as a
 * provider's own subscription invoice: billing has nothing to reverse, but a dispute still needs a
 * response at the provider.
 */
function logUnsold(
	payload: Payload,
	provider: string,
	hint: Extract<NoticeHint, { kind: 'refund' | 'dispute' | 'fraudWarning' }>,
) {
	if (hint.kind === 'fraudWarning') {
		payload.logger.warn({
			provider,
			warningRef: hint.warningRef,
			providerRef: hint.providerRef,
			msg: 'An early fraud warning arrived for a payment billing did not sell; review the charge at the provider.',
		})
	} else if (hint.kind === 'dispute') {
		payload.logger.warn({
			provider,
			disputeRef: hint.disputeRef,
			providerRef: hint.providerRef,
			state: hint.state,
			msg: 'A dispute arrived for a payment billing did not sell; resolve it with the provider.',
		})
	} else if (hint.succeeded) {
		payload.logger.info({
			provider,
			refundRef: hint.refundRef,
			providerRef: hint.providerRef,
			amount: hint.amount,
			msg: 'A refund arrived for a payment billing did not sell; nothing was reversed.',
		})
	}
}

/**
 * @description Acts on a fraud warning for a payment billing sold: `log` only tells an operator,
 * `flag` and `hold` put the payment under staff review.
 */
async function applyFraudWarning(
	payload: Payload,
	catalog: BillingCatalog,
	gateway: PaymentGateway,
	payment: PaymentRecord,
	input: { readonly warningRef: string; readonly fraudWarnings: FraudWarnings },
): Promise<Result<NoticeOutcome, SettleError>> {
	if (input.fraudWarnings === 'log') {
		payload.logger.warn({
			provider: gateway.provider,
			warningRef: input.warningRef,
			payment: payment.reference,
			msg: 'The provider raised an early fraud warning; review the charge and consider refunding it.',
		})
		return ok('ignored')
	}
	const reviewed = await paymentOperations(catalog).review(payload, {
		reference: payment.reference,
		warningRef: input.warningRef,
		mode: input.fraudWarnings,
	})
	return reviewed.ok ? ok('reviewed') : reviewed
}

/**
 * @description Applies a verified notice. A payment notice settles the payment through a lookup; a
 * succeeded refund reverses its share once; a decided dispute state is recorded once; a fraud
 * warning is logged, or flags or holds its payment as `fraudWarnings` says. Notices about
 * payments billing did not start, refunds not yet succeeded and undecided disputes are ignored.
 */
export async function applyNotice(
	payload: Payload,
	catalog: BillingCatalog,
	gateway: PaymentGateway,
	hint: Exclude<NoticeHint, { kind: 'unrelated' }>,
	fraudWarnings: FraudWarnings = 'log',
): Promise<Result<NoticeOutcome, SettleError>> {
	if (hint.kind === 'payment') {
		const payment = await noticedPayment(payload, gateway, hint)
		return payment === undefined || payment.status === 'confirmed'
			? ok('ignored')
			: settle(payload, catalog, gateway, payment)
	}
	const payment = await paymentByProviderRef(payload, gateway.provider, hint.providerRef)
	if (payment === undefined) {
		logUnsold(payload, gateway.provider, hint)
		return ok('ignored')
	}
	if (hint.kind === 'fraudWarning') {
		return applyFraudWarning(payload, catalog, gateway, payment, {
			warningRef: hint.warningRef,
			fraudWarnings,
		})
	}
	const operations = paymentOperations(catalog)
	if (hint.kind === 'refund') {
		if (!hint.succeeded) {
			return ok('ignored')
		}
		const reversed = await operations.reverse(payload, {
			reference: payment.reference,
			amount: hint.amount,
			cause: 'refund',
			eventId: hint.refundRef,
		})
		return reversed.ok ? ok('reversed') : reversed
	}
	if (hint.state === null) {
		return ok('ignored')
	}
	const recorded = await operations.dispute(payload, {
		reference: payment.reference,
		eventId: `${hint.disputeRef}:${hint.state}`,
		state: hint.state,
	})
	return recorded.ok ? ok('disputed') : recorded
}

/** @description What one reconcile run did. */
export interface ReconcileReport {
	readonly checked: number
	readonly confirmed: number
	readonly failed: number
	readonly unchanged: number
	readonly errors: number
}

/** @description Payments a run leaves alone: a checkout this young may still be in progress. */
const SETTLE_AFTER_MS = 2 * 60_000

/**
 * @description Settles a bounded batch of pending payments whose notice may never have come,
 * least recently checked first. Each settles on its own, so one failure does not stop the rest.
 */
export async function reconcile(
	payload: Payload,
	catalog: BillingCatalog,
	gateways: readonly PaymentGateway[],
	input: { readonly batch: number; readonly now?: Date },
): Promise<ReconcileReport> {
	const now = input.now ?? new Date()
	const byName = new Map(gateways.map((gateway) => [gateway.provider, gateway]))
	const due = await pendingCheckouts(payload, {
		providers: [...byName.keys()],
		before: new Date(now.getTime() - SETTLE_AFTER_MS),
		limit: input.batch,
	})
	const counts = { checked: 0, confirmed: 0, failed: 0, unchanged: 0, errors: 0 }
	// Sequential on purpose: small or embedded databases may admit one connection, and the batch is
	// bounded.
	for (const payment of due) {
		const gateway = byName.get(payment.provider)
		const settled =
			gateway === undefined
				? err({ code: 'UNKNOWN_PAYMENT' as const, message: 'No gateway for this payment.' })
				: await settle(payload, catalog, gateway, payment, now)
		counts.checked += 1
		if (settled.ok) {
			counts[settled.value] += 1
		} else {
			counts.errors += 1
			payload.logger.warn({
				code: settled.error.code,
				payment: payment.reference,
				msg: 'Payment not settled',
			})
		}
	}
	return counts
}
