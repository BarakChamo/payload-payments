/**
 * @description Server-side credit commerce for product code: an account's credit balance, offers
 * bought with credits, and payments a product's own flow takes (an in-app store receipt, a payment
 * link, a partner's settlement report). These are the same operations the billing endpoints and
 * provider webhooks use, bound to the catalog, so a product never writes ledger rows itself.
 * Callers authorize the account and the event first.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'

import type { BillingCatalog, QuoteError, TypeBalance } from '../index.js'
import { accountById } from './accounts.js'
import { balanceOf } from './balance.js'
import { purchaseOffer } from './offers.js'
import type { OfferError, OfferPurchase } from './offers.js'
import { createPayment, paymentOperations } from './payments.js'
import type { PaymentOperations, PaymentRecord } from './payments.js'
import { quoteIn } from './rates.js'
import type { RateSource, UnknownPack } from './rates.js'

/** @description The account id names no billing account. */
export interface NoBillingAccount {
	readonly code: 'NO_BILLING_ACCOUNT'
	readonly message: string
}

const noAccount: NoBillingAccount = {
	code: 'NO_BILLING_ACCOUNT',
	message: 'That account does not exist.',
}

/** @description An account's credits as product code reads them. */
export interface CreditBalance {
	/** @description Spendable credits in lots, all types together. */
	readonly credits: number
	/** @description Spendable credits and the next expiry of each credit type, in catalog order. */
	readonly balances: readonly TypeBalance[]
	/** @description Credits owed from reversals, repaid from the next credits issued. */
	readonly debt: number
	/** @description Credits held by open reservations. */
	readonly held: number
	/** @description Period credits and meter allowances left under the account's plan. */
	readonly remaining: {
		readonly credits: number
		readonly meters: Readonly<Record<string, number>>
	}
}

/** @description What product code asks for to take a payment for a credit pack. */
export interface PaymentRequest {
	readonly account: string
	readonly pack: string
	/** @description Lower-case ISO code; the catalog's primary currency when omitted. */
	readonly currency?: string
	/** @description The name recorded on the payment; the provider that later confirms it. */
	readonly provider: string
	/** @description Converts the primary price when the pack has no price point in `currency`. */
	readonly rates?: RateSource
}

/** @description Credit commerce bound to a catalog. */
export interface ProductCommerce {
	/**
	 * @description Reads an account's credits. Like every balance read, it first returns abandoned
	 * reservations and writes off expired lots, so a scheduled job that reads each account is an
	 * expiry sweep.
	 */
	readonly balance: (
		payload: Payload,
		account: string,
		now?: Date,
	) => Promise<Result<CreditBalance, NoBillingAccount>>
	/**
	 * @description Buys an offer with credits once per key within the account (the same key the
	 * purchase endpoint takes): the spend and the access grant are written together. Fails with
	 * `INSUFFICIENT_CREDITS`, `UNKNOWN_OFFER`, `OFFER_UNAVAILABLE`, `KEY_CONFLICT` or
	 * `BILLING_BUSY`.
	 */
	readonly buyOffer: (
		payload: Payload,
		input: { readonly account: string; readonly offer: string; readonly key: string },
	) => Promise<Result<OfferPurchase, OfferError | NoBillingAccount>>
	/**
	 * @description Payment operations for product-run payment flows: `create` quotes a pack on sale
	 * and records a pending payment; `confirm`, `fail`, `reverse` and `dispute` move it on, each
	 * idempotent, exactly as a provider's webhook would.
	 */
	readonly payments: PaymentOperations & {
		readonly create: (
			payload: Payload,
			input: PaymentRequest,
		) => Promise<Result<PaymentRecord, QuoteError | UnknownPack | NoBillingAccount>>
	}
}

/** @description Binds the credit commerce operations to a catalog. */
export function productCommerce(catalog: BillingCatalog): ProductCommerce {
	return {
		balance: async (payload, account, now = new Date()) => {
			if ((await accountById(payload, account)) === undefined) {
				return err(noAccount)
			}
			const read = await balanceOf(payload, catalog, account, now)
			return ok({
				credits: read.purchased,
				balances: read.balances,
				debt: read.debt,
				held: read.heldCredits,
				remaining: read.remaining,
			})
		},
		buyOffer: async (payload, input) => {
			const account = await accountById(payload, input.account)
			if (account === undefined) {
				return err(noAccount)
			}
			// Scoped as the purchase endpoint scopes it, so either path replays the other.
			return purchaseOffer(payload, catalog, {
				account,
				offer: input.offer,
				key: `${account.id}:${input.key}`,
			})
		},
		payments: {
			...paymentOperations(catalog),
			create: async (payload, input) => {
				const account = await accountById(payload, input.account)
				if (account === undefined) {
					return err(noAccount)
				}
				const quote = await quoteIn(payload, catalog, input.rates, {
					pack: input.pack,
					currency: input.currency ?? catalog.currency,
				})
				if (!quote.ok) {
					return quote
				}
				return ok(
					await createPayment(payload, {
						account,
						quote: quote.value,
						provider: input.provider,
						quoteMinutes: catalog.quoteMinutes,
					}),
				)
			},
		},
	}
}
