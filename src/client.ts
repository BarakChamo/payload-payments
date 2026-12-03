/**
 * @description Typed billing operations over a caller-provided fetch transport. Every call goes to
 * the billing plugin's routes under `base` (where the host serves them, `/api/billing` by default);
 * accounts themselves (selecting or creating a team) are the host auth's, not billing's. Browsers
 * use the signed-in calls; a server with the service account's credentials in its transport also
 * debits, releases and reads reservations.
 */
import { err, ok, tryAsync } from '@tenets/result'
import type { z } from 'zod'

import type { BillingCatalog } from './catalog.js'
import { planQuote, changeResult } from './changes.js'
import {
	billingSchemas,
	billingErrorResponseSchema,
	checkoutResponseSchema,
	debitResponseSchema,
	offerPurchaseResponseSchema,
	releaseResponseSchema,
	reservationStatusSchema,
} from './http.js'
import type { DebitRequest } from './http.js'

/** @description Where the client finds billing's routes. */
export interface BillingClientOptions {
	/**
	 * @description The billing routes' path or URL, such as `/cms/api/billing` when Payload's API is
	 * mounted elsewhere; `/api/billing` by default.
	 */
	readonly base?: string
}

export { formatMoney, packContents, packPrice, sellingCurrencies } from './storefront.js'
export type { PackPrice, StorefrontGrant, StorefrontPack, StorefrontSnapshot } from './storefront.js'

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
		const outcome = await tryAsync(
			async () => {
				const response = await fetcher(`${base}/${path}`, {
					cache: 'no-store',
					credentials: 'same-origin',
					...(body === undefined
						? {}
						: {
								method: 'POST',
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify(body),
							}),
				})
				const data: unknown = await response.json()
				if (!response.ok) {
					const reason = billingErrorResponseSchema.safeParse(data)
					return err(
						reason.success
							? reason.data.error
							: { code: 'UNAVAILABLE', message: 'Billing is unavailable.' },
					)
				}
				const parsed = schema.safeParse(data)
				return parsed.success
					? ok(parsed.data)
					: err({ code: 'INVALID_RESPONSE', message: 'Billing returned an incompatible response.' })
			},
			() => ({ code: 'UNAVAILABLE', message: 'The billing service is unreachable.' }),
		)
		return outcome.ok ? outcome.value : err(outcome.error)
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
		/** @description Returns a reservation's held credits, as the service account. */
		release: async (reservation: string) => call('release', releaseResponseSchema, { reservation }),
		/** @description Whether a reservation the caller can see was released. */
		reservation: async (id: string) =>
			call(`reservations/${encodeURIComponent(id)}`, reservationStatusSchema),
		changePlan: async (
			input:
				| { accountId: string; operation: 'confirm'; token: string }
				| { accountId: string; operation: 'undo' },
		) => call('plan-change', changeResult, input),
	}
}
