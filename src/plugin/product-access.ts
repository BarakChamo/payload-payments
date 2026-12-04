/**
 * @description Bind trusted server-side product hooks to their catalog. Callers authorize the
 * account and event before issuing a grant, crediting or charging an account, buying an offer,
 * taking a payment, or reading its access or credits. Payment provider adapters a product adds
 * implement the types exported here.
 */
import { err, ok } from '@tenets/result'
import type { Payload, PayloadRequest } from 'payload'
import { z } from 'zod'

import type { BillingCatalog } from '../index.js'
import { accountEntitlements } from './access-grants.js'
import { accountById, resolvePayer } from './accounts.js'
import { transactionOf } from './entries.js'
import { debit } from './ledger.js'
import { accountRef, accountsOf, slugsOf } from './ports.js'
import { productCommerce } from './product-commerce.js'
import { issueCredits } from './purchases.js'
import { planOf } from './subscription.js'
import { writesOf } from './writes.js'

export type { PaymentOperations, PaymentRecord } from './payments.js'
export type { RateSource, UnknownPack } from './rates.js'
export type { IssueError } from './purchases.js'
export type { OfferError, OfferPurchase } from './offers.js'
export type {
	CreditBalance,
	NoBillingAccount,
	PaymentRequest,
	ProductCommerce,
} from './product-commerce.js'
export type { DebitError, DebitResult } from './ledger.js'

const persisted = z.object({
	account: z.union([z.number(), z.string()]).transform(String),
	plan: z.string(),
	reason: z.string(),
	expiresAt: z.coerce.date(),
})

export function createAccountAccess<
	M extends string,
	P extends string,
	L extends string,
	F extends string,
>(catalog: BillingCatalog<M, P, L, F>) {
	async function read(payload: Payload, account: string, now = new Date(), req?: PayloadRequest) {
		const base = await planOf(payload, catalog, account, now, req)
		const access = await accountEntitlements(payload, catalog, account, base.plan, now, req)
		return {
			plan: base.plan,
			hasFeature: (key: F) => access.features[key] === true,
			limit: (key: L) => access.limits[key] ?? 0,
			grants: access.accessGrants,
		}
	}
	return {
		read,
		...productCommerce(catalog),
		/**
		 * @description Grants credits for a product event (a sign-up bonus, a daily reward), once per
		 * key. Each credit type's lots expire as the catalog declares.
		 */
		async credit(
			payload: Payload,
			input: {
				account: string
				key: string
				grants: Readonly<Record<string, number>>
				reason: string
				label?: string
				note?: string
			},
			req?: PayloadRequest,
		) {
			return issueCredits(
				payload,
				catalog,
				{ ...input, accountId: input.account, kind: 'adjustment' },
				req,
			)
		},
		/**
		 * @description Charges a product-priced cost (an item, an episode, a level) once per key. Fails
		 * with `INSUFFICIENT_CREDITS` and what was needed and available when the account is short.
		 */
		async spend(
			payload: Payload,
			input: { account: string; key: string; credits: number; label: string },
		) {
			const account = await accountById(payload, input.account)
			if (account === undefined) {
				return err({ code: 'NO_BILLING_ACCOUNT' as const, message: 'That account does not exist.' })
			}
			return debit(payload, catalog, {
				account,
				key: input.key,
				credits: input.credits,
				label: input.label,
				overageBilling: false,
			})
		},
		async forSession(req: PayloadRequest) {
			const session = await accountsOf(req.payload).session(req.payload, req.headers)
			if (!session) {
				return err({ code: 'UNAUTHENTICATED' as const, message: 'Sign in to use this feature.' })
			}
			const payer = await resolvePayer(req.payload, catalog, {
				user: session.user,
				accountId: session.activeAccountId ?? undefined,
			})
			if (!payer.ok) {
				return payer
			}
			return ok(await read(req.payload, payer.value.id, new Date(), req))
		},
		async grant(
			payload: Payload,
			input: { account: string; plan: NoInfer<P>; key: string; reason: string; expiresAt: Date },
			req?: PayloadRequest,
		) {
			const query = {
				collection: slugsOf(payload).accessGrants,
				where: { key: { equals: input.key } },
				depth: 0,
				limit: 1,
				overrideAccess: true,
				...(req ? { req } : {}),
			}
			const existing = async () => {
				const found = await payload.find({ ...query })
				return found.docs[0]
			}
			const replay = (doc: unknown) => {
				const row = persisted.parse(doc)
				return row.account === input.account &&
					row.plan === input.plan &&
					row.reason === input.reason &&
					row.expiresAt.getTime() === input.expiresAt.getTime()
					? ok('replayed' as const)
					: err({ code: 'GRANT_KEY_CONFLICT' as const })
			}
			const prior = await existing()
			if (prior) {
				return replay(prior)
			}
			const enclosed = transactionOf(req)
			try {
				await writesOf(payload).create({
					collection: slugsOf(payload).accessGrants,
					data: {
						...input,
						account: accountRef(payload, input.account),
						expiresAt: input.expiresAt.toISOString(),
					},
					overrideAccess: true,
					...(req ? { req } : {}),
				})
				return ok('issued' as const)
			} catch (error) {
				// An enclosing transaction owns its retry on a uniqueness conflict.
				if (enclosed) {
					throw error
				}
				const concurrent = await existing()
				if (concurrent) {
					return replay(concurrent)
				}
				throw error
			}
		},
	}
}
