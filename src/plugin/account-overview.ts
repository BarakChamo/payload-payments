/**
 * @description One account's billing at a glance, for staff: its plan and subscription, balances by
 * credit type, held reservations, newest ledger rows and payments. The admin view renders it; it
 * authorizes nothing, so callers check `access.read` first.
 */

import type { Payload } from 'payload'

import type { HistoryEntry, PaymentSummary, SubscriptionResponse } from '../http-history.js'
import { holdExpired, holdExpiresAt } from '../index.js'
import type { BillingCatalog, FailurePolicy, Hold } from '../index.js'
import { accountById } from './accounts.js'
import type { Account } from './accounts.js'
import { latestSubscription, ledgerPage, paymentsPage } from './history.js'
import { balanceOf } from './ledger.js'

/** @description How many ledger rows and payments the overview shows. */
const OVERVIEW_ROWS = 10

/** @description A reservation still holding credits. */
interface HeldReservation {
	readonly id: string
	readonly operation: string
	readonly meter?: string | undefined
	readonly quantity: number
	readonly credits: number
	readonly expiresAt: string
	readonly onFailure: FailurePolicy
}

/** @description A hold as the overview lists it. */
function heldReservation(hold: Hold): HeldReservation {
	return {
		id: hold.key,
		operation: hold.operation,
		quantity: hold.quantity,
		credits: hold.credits,
		expiresAt: holdExpiresAt(hold).toISOString(),
		onFailure: hold.onFailure ?? 'release',
		...(hold.meter === undefined ? {} : { meter: hold.meter }),
	}
}

/** @description One account's billing at a glance. */
export interface AccountOverview {
	readonly account: Account
	readonly plan: string
	readonly status: string
	readonly periodEnd: string
	readonly subscription: SubscriptionResponse['subscription']
	readonly balances: readonly {
		readonly type: string
		readonly credits: number
		readonly nextExpiry: { readonly at: string; readonly credits: number } | null
	}[]
	/** @description Credits in spendable lots, all types together. */
	readonly purchased: number
	readonly heldCredits: number
	readonly debt: number
	readonly reservations: readonly HeldReservation[]
	readonly ledger: readonly HistoryEntry[]
	readonly payments: readonly PaymentSummary[]
}

/** @description The account's billing now, or `undefined` when there is no such account. */
export async function accountOverview(
	payload: Payload,
	catalog: BillingCatalog,
	accountId: string,
	now: Date = new Date(),
): Promise<AccountOverview | undefined> {
	const account = await accountById(payload, accountId)
	if (account === undefined) {
		return undefined
	}
	const balance = await balanceOf(payload, catalog, account.id, now, false)
	const [subscription, ledger, payments] = await Promise.all([
		latestSubscription(payload, account.id),
		ledgerPage(payload, catalog, account.id, { limit: OVERVIEW_ROWS, staff: true }, balance.state),
		paymentsPage(payload, account.id, { page: 1, limit: OVERVIEW_ROWS }),
	])
	const reservations = Object.values(balance.state.holds)
		.filter((hold) => !holdExpired(hold, now))
		.map((hold) => heldReservation(hold))
	return {
		account,
		plan: balance.plan.plan,
		status: balance.plan.status,
		periodEnd: balance.period.end.toISOString(),
		subscription,
		balances: balance.balances.map((entry) => ({
			type: entry.type,
			credits: entry.credits,
			nextExpiry:
				entry.nextExpiry === null
					? null
					: { at: entry.nextExpiry.at.toISOString(), credits: entry.nextExpiry.credits },
		})),
		purchased: balance.purchased,
		heldCredits: balance.heldCredits,
		debt: balance.debt,
		reservations,
		ledger: ledger.entries,
		payments: payments.payments,
	}
}
