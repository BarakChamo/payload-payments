/**
 * @description Typed billing operations over a caller-provided fetch transport. Every call goes to
 * the billing plugin's routes under `base` (where the host serves them, `/api/billing` by default);
 * accounts themselves (selecting or creating a team) are the host auth's, not billing's. Browsers
 * use the signed-in calls; a server with the service account's credentials in its transport also
 * debits and ends reservations, though `serviceBillingClient` is made for that. Also exported here:
 * the storefront helpers, the price and pack labels, the snapshot `gate`, and `forwardingFetch`.
 */
import type { z } from 'zod'

import type { BillingCatalog } from './catalog.js'
import { planQuote, changeResult } from './changes.js'
import { DEFAULT_TIMEOUT_MS, callBilling, queryOf } from './client-transport.js'
import {
	billingSchemas,
	checkoutResponseSchema,
	debitResponseSchema,
	historyPageSchema,
	offerPurchaseResponseSchema,
	paymentsPageSchema,
	releaseResponseSchema,
	reservationSchema,
	subscriptionResponseSchema,
} from './http.js'
import type { DebitRequest } from './http.js'

/** @description Where the client finds billing's routes. */
export interface BillingClientOptions {
	/**
	 * @description The billing routes' path or URL, such as `/cms/api/billing` when Payload's API is
	 * mounted elsewhere; `/api/billing` by default.
	 */
	readonly base?: string
	/**
	 * @description Milliseconds to wait for each call before it fails as `UNAVAILABLE`; 15000 by
	 * default.
	 */
	readonly timeoutMs?: number
}

export { formatMoney, packContents, packPrice, sellingCurrencies } from './storefront.js'
export type {
	PackPrice,
	StorefrontGrant,
	StorefrontPack,
	StorefrontSnapshot,
} from './storefront.js'
export { creditsPerPeriodLabel, packLotsLabel, planPriceLabel, priceLabel } from './labels.js'
export type { Interval, LabelWords, PricedPlan } from './labels.js'
export { gate } from './gate.js'
export type { GateCheck, GateReason, GateResult, GateSnapshot } from './gate.js'
export { canUndoChange, pendingChange, planOptions } from './plan-options.js'
export type {
	PendingAccount,
	PendingChange,
	PlanOption,
	PlanOptionPlan,
	PlanOptionsAccount,
	PlanOptionState,
	UndoAccount,
} from './plan-options.js'
export { PAYER_CODES, forwardingFetch, serviceBillingClient } from './service-client.js'
export type {
	ServiceBillingClient,
	ServiceCharge,
	ServiceClientOptions,
	ServiceError,
	ServiceReservation,
} from './service-client.js'
export type { CallFailure } from './client-transport.js'

/** @description A page of history: the cursor a previous page returned, and how many rows. */
export interface PageRequest {
	readonly cursor?: string | undefined
	readonly limit?: number | undefined
}

const reservationRoute = (id: string, action?: string) =>
	`reservations/${encodeURIComponent(id)}${action === undefined ? '' : `/${action}`}`
const accountRoute = (accountId: string, record: string) =>
	`accounts/${encodeURIComponent(accountId)}/${record}`

export function createBillingClient<
	M extends string,
	P extends string,
	L extends string,
	F extends string,
>(
	catalog: BillingCatalog<M, P, L, F>,
	fetcher: typeof fetch = async (input, init) => fetch(input, init),
	settings: BillingClientOptions = {},
) {
	const base = (settings.base ?? '/api/billing').replace(/\/$/u, '')
	const schemas = billingSchemas(catalog)
	async function call<T>(path: string, schema: z.ZodType<T>, body?: unknown) {
		return callBilling(fetcher, {
			url: `${base}/${path}`,
			schema,
			init: { credentials: 'same-origin' },
			timeoutMs: settings.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			...(body === undefined ? {} : { body }),
		})
	}
	return {
		/**
		 * @description The subscription provider's checkout for a paid plan; `returnUrl` is on this
		 * origin.
		 */
		checkoutPlan: async (accountId: string, plan: P, annual: boolean, returnUrl?: string) =>
			call('subscriptions/checkout', checkoutResponseSchema, {
				accountId,
				plan,
				annual,
				...(returnUrl === undefined ? {} : { returnUrl }),
			}),
		/** @description The subscription provider's billing portal for the account. */
		openPortal: async (accountId: string, returnUrl?: string) =>
			call('subscriptions/portal', checkoutResponseSchema, {
				accountId,
				...(returnUrl === undefined ? {} : { returnUrl }),
			}),
		getAccounts: async () => call('accounts', schemas.accounts),
		getCatalog: async () => call('catalog', schemas.catalog),
		buyPack: async (
			accountId: string,
			pack: string,
			options: { readonly currency?: string; readonly provider?: string } = {},
		) =>
			call('credit-packs/checkout', checkoutResponseSchema, {
				accountId,
				pack,
				...options,
			}),
		buyOffer: async (accountId: string, offer: string, key: string) =>
			call('offers/purchase', offerPurchaseResponseSchema, { accountId, offer, key }),
		previewChange: async (accountId: string, plan: P) =>
			call('plan-change', planQuote, { operation: 'preview', accountId, plan }),
		/** @description Charges for work as the service account; the key makes it happen once. */
		debit: async (request: DebitRequest) => call('debit', debitResponseSchema, request),
		/** @description Refunds a reservation's held credits, as the service account. */
		release: async (reservation: string) => call('release', releaseResponseSchema, { reservation }),
		/** @description Keeps all of a reservation, or `quantity` units, as the service account. */
		capture: async (id: string, capture: { readonly quantity?: number } = {}) =>
			call(reservationRoute(id, 'capture'), reservationSchema, capture),
		/** @description Ends a reservation under its failure policy, as the service account. */
		fail: async (id: string) => call(reservationRoute(id, 'fail'), reservationSchema, {}),
		/** @description Moves a reservation's expiry to `ttlMinutes` from now, as the service account. */
		extend: async (id: string, ttlMinutes: number) =>
			call(reservationRoute(id, 'extend'), reservationSchema, { ttlMinutes }),
		/** @description A reservation the caller can see: its status, and whether it was released. */
		reservation: async (id: string) => call(reservationRoute(id), reservationSchema),
		/** @description The account's ledger, newest first; pass `nextCursor` back for the next page. */
		ledger: async (accountId: string, page: PageRequest = {}) =>
			call(`${accountRoute(accountId, 'ledger')}${queryOf({ ...page })}`, historyPageSchema),
		/** @description The account's payments, newest first. */
		payments: async (accountId: string, page: PageRequest = {}) =>
			call(`${accountRoute(accountId, 'payments')}${queryOf({ ...page })}`, paymentsPageSchema),
		/** @description The account's live subscription, else its latest, else `null`. */
		subscription: async (accountId: string) =>
			call(accountRoute(accountId, 'subscription'), subscriptionResponseSchema),
		changePlan: async (
			input:
				| { accountId: string; operation: 'confirm'; token: string }
				| { accountId: string; operation: 'undo' },
		) => call('plan-change', changeResult, input),
	}
}
