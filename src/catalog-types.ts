/**
 * @description The billing catalog's public types: what a product writes (`CatalogInput`) and what
 * `defineBilling` returns (`BillingCatalog`), with the meters, plans, credit types, offers and
 * reversal policy they hold, plus the account types and the `credits` grant pool they name, and the
 * pack input schema and parsed `CreditPack` shape, with the small helpers over them (`keysOf`,
 * `grantLines`). Packs have two owners: code-owned packs are declared in the catalog, and admins
 * manage further packs as data; `packs.ts` checks both. The pack schema lives here, not there, so
 * the wire contract can project packs without loading pack logic.
 */

import { z } from 'zod'

import { normalizeCurrency } from './money.js'

/**
 * @description Which accounts can hold a balance. Accounts live in the host's own collection, behind
 * the plugin's `BillingAccounts` port: `personal` is the one each person gets automatically, `team`
 * is one people create and join.
 */
export const ACCOUNT_TYPES = ['personal', 'team'] as const
export type AccountType = (typeof ACCOUNT_TYPES)[number]

/** @description Catalog keys and pack keys: lower snake case. */
export const KEY_PATTERN = /^[a-z][a-z0-9_]*$/u

/** @description The grant pool every plan may fill, alongside one pool per meter. */
export const CREDITS = 'credits'

/** @description How long a payment quote can be paid when the catalog does not say. */
export const DEFAULT_QUOTE_MINUTES = 30

/** @description One metered action. */
export interface MeterInput<F extends string = string> {
	readonly requiresFeature?: NoInfer<F>
	readonly gated?: boolean
	readonly label: string
	/** @description The unit callers report, such as `token`, `image` or `minute`. */
	readonly unit: string
	/** @description Credits one unit costs once the meter's own allowance is spent; may be fractional. */
	readonly credits: number
	/**
	 * @description When set, usage the account cannot cover is billed afterwards through a Stripe meter
	 * at this many cents per unit (decimals allowed) instead of being refused.
	 */
	readonly overage?: { readonly unitAmount: number }
	/**
	 * @description How this meter's reservations behave unless a call says otherwise: how long one
	 * lasts (`ttlMinutes`, default 10), the longest a call may ask for (`maxTtlMinutes`, default a
	 * day), and what one keeps when its work fails or it expires (`onFailure`, default `release`).
	 */
	readonly reservation?: {
		readonly ttlMinutes?: number
		readonly maxTtlMinutes?: number
		readonly onFailure?: 'release' | 'capture' | { readonly capture: number }
	}
}

/** @description A tier of product access. Invite-only tiers may omit pricing. */
export interface PlanInput<M extends string, L extends string, F extends string = string> {
	readonly enrollment?: 'self_serve' | 'invite'
	readonly features?: readonly NoInfer<F>[]
	readonly label: string
	/** @description Prices in the catalog's minor currency unit (cents for USD). */
	readonly price?: { readonly monthly: number; readonly annual?: number }
	/** @description What each period grants: `credits`, or units of a named meter used before credits. */
	readonly actions?: Readonly<Partial<Record<NoInfer<M>, { readonly dailyLimit?: number }>>>
	readonly grants: Readonly<Partial<Record<NoInfer<M> | typeof CREDITS, number>>>
	/** @description Caps the product enforces itself, such as seats or projects. */
	readonly limits: Readonly<Record<L, number>>
	/** @description Which accounts may subscribe; defaults to every account type the catalog bills. */
	readonly accounts?: readonly AccountType[]
	readonly trialDays?: number
}

/**
 * @description A kind of credit the catalog issues. Lots of a type expire `expiresAfterDays` after
 * they are issued (never when unset), and spending draws types in ascending `priority`.
 */
export interface CreditTypeInput {
	readonly label: string
	/** @description Lower is spent first; ties spend the soonest-expiring lot first. */
	readonly priority: number
	readonly expiresAfterDays?: number
}

/**
 * @description What product code, a seed or an admin writes for a pack; `parseCreditPack` checks it
 * against the catalog. Lives beside the catalog types so the wire contract needs no pack logic.
 */
export const creditPackInputSchema = z.object({
	/** @description Lower snake case; names the pack in payments and checkouts, so it never changes. */
	key: z.string().regex(KEY_PATTERN, 'keys are lower snake case'),
	label: z.string().min(1),
	/** @description Shorthand: paid credits, issued as the catalog's default credit type. */
	credits: z.number().positive().optional(),
	/** @description Shorthand: extra credits issued as the catalog's bonus credit type. */
	bonus: z.number().nonnegative().optional(),
	/**
	 * @description Credits by credit type, for any mix of the catalog's types; replaces the
	 * shorthand.
	 */
	grants: z.record(z.string(), z.number().positive()).optional(),
	/** @description The price in the catalog's primary currency, in minor units. */
	price: z.int().positive(),
	/** @description Price points in the catalog's further currencies, in each one's minor units. */
	// Currency keys in any case are stored in lower case.
	prices: z.record(z.string().transform(normalizeCurrency), z.int().positive()).optional(),
	/** @description Storefront position, lowest first; ties order by key. Defaults to 0. */
	sortOrder: z.int().optional(),
})
export type CreditPackInput = z.input<typeof creditPackInputSchema>

/** @description A pack checked against the catalog, with its grants by credit type. */
export interface CreditPack {
	readonly key: string
	readonly label: string
	/** @description The total credits the pack issues across its credit types. */
	readonly credits: number
	readonly price: number
	/** @description Every explicit price point, the primary currency included. */
	readonly prices: Readonly<Record<string, number>>
	/** @description Credits issued per credit type, one lot each, in the order the pack states them. */
	readonly grants: Readonly<Record<string, number>>
	/** @description Storefront position, lowest first; ties order by key. */
	readonly sortOrder: number
}

/**
 * @description A pack declared in product code: owned by code, so admins see it on sale but cannot
 * edit or archive it. Declaration order is its storefront position unless it sets `sortOrder`.
 */
export type CodeCreditPackInput = Omit<CreditPackInput, 'key'>

/** @description Access to a plan for a fixed duration, bought with credits. */
export interface OfferInput<P extends string> {
	readonly label: string
	readonly plan: NoInfer<P>
	readonly durationDays: number
	readonly credits: number
}

/** @description What happens to credits already spent when a payment is refunded or charged back. */
export type ReversalPolicy = 'absorb' | 'debt'

/** @description How payment reversals treat spent credits and access bought with them. */
export interface ReversalsInput {
	/** @description Defaults to `absorb`: the seller writes off credits already spent. */
	readonly refund?: ReversalPolicy
	/** @description Defaults to `debt`: spent credits become debt that later credits repay. */
	readonly chargeback?: ReversalPolicy
	/** @description Defaults to true: access bought with reversed credits is revoked. */
	readonly revokeAccess?: boolean
}

/** @description Converting the primary price into a currency the pack has no explicit price in. */
export interface ConversionInput {
	/** @description `major` rounds up to a whole unit of the currency; `minor` to its smallest unit. */
	readonly round: 'minor' | 'major'
}

/** @description What a product writes. */
export interface CatalogInput<
	M extends string,
	P extends string,
	L extends string,
	F extends string = string,
> {
	/** @description Prefixes every Stripe lookup key, so several products can share one account. */
	readonly id: string
	/** @description The primary ISO currency code, lower case: plans, reporting and conversion. */
	readonly currency: string
	/** @description Further currencies credit packs may be priced in. */
	readonly currencies?: readonly string[]
	/** @description Allows packs without an explicit price in a currency to convert the primary one. */
	readonly conversion?: ConversionInput
	/**
	 * @description How long a payment's quote can be paid, in minutes (30 to 1440, default 30).
	 * Providers close their checkout when it lapses, so a changed price or rate never charges late.
	 */
	readonly quoteMinutes?: number
	readonly accounts: readonly AccountType[]
	readonly defaultPlan?: NoInfer<P>
	readonly features?: Readonly<Record<F, string>>
	readonly transitions?: Readonly<
		Partial<
			Record<NoInfer<P>, Readonly<Partial<Record<NoInfer<P>, 'immediate' | 'renewal' | 'blocked'>>>>
		>
	>
	readonly meters: Readonly<Record<M, MeterInput<F>>>
	readonly plans: Readonly<Record<P, PlanInput<M, L, F>>>
	/** @description The credit types issued; omitted, one never-expiring `credits` type. */
	readonly creditTypes?: Readonly<Record<string, CreditTypeInput>>
	/** @description The type adjustments and a pack's `credits` shorthand issue. */
	readonly defaultCreditType?: string
	/**
	 * @description The type a pack's `bonus` shorthand issues, distinct from the default type.
	 * Omitted, the shorthand carries no bonus; explicit `grants` may still issue any type.
	 */
	readonly bonusCreditType?: string
	/**
	 * @description Packs owned by product code, by key, checked when the catalog loads. Admins add
	 * further packs as data; a code pack's key is reserved, so no admin pack can take it.
	 */
	readonly creditPacks?: Readonly<Record<string, CodeCreditPackInput>>
	/** @description Credits are whole numbers: costs round up and prorated grants round down. */
	readonly integerCredits?: boolean
	/**
	 * @description Why credits come in, beyond the built-in `purchase` and `adjustment` (relabel them
	 * here).
	 */
	readonly reasons?: Readonly<Record<string, string>>
	/** @description Time-limited plan access sold for credits. */
	readonly offers?: Readonly<Record<string, OfferInput<P>>>
	readonly reversals?: ReversalsInput
}

/** @description A parsed catalog, typed by its own keys. */
export interface BillingCatalog<
	M extends string = string,
	P extends string = string,
	L extends string = string,
	F extends string = string,
> extends Omit<
	CatalogInput<M, P, L, F>,
	'creditTypes' | 'reversals' | 'currencies' | 'offers' | 'reasons' | 'quoteMinutes' | 'creditPacks'
> {
	readonly quoteMinutes: number
	/** @description The code-owned packs, parsed, by key; empty when product code declares none. */
	readonly creditPacks: Readonly<Record<string, CreditPack>>
	/** @description The priceless plan accounts without a subscription are on. */
	readonly freePlan: P
	readonly creditTypes: Readonly<Record<string, CreditTypeInput>>
	readonly defaultCreditType: string
	readonly currencies: readonly string[]
	readonly offers: Readonly<Record<string, OfferInput<P>>>
	/** @description Every reason a credit may come in for, built-ins included, with its label. */
	readonly reasons: Readonly<Record<string, string>>
	readonly reversals: Required<ReversalsInput>
}

/** @description A record's own keys, typed as its key union. */
export function keysOf<T extends string>(record: Readonly<Record<T, unknown>>): readonly T[] {
	return Object.keys(record).filter((key): key is T => Object.hasOwn(record, key))
}

/**
 * @description A pack's lots as clients show them: each credit type's label and expiry beside the
 * amount, in the order the pack states them.
 */
export function grantLines(
	catalog: Pick<BillingCatalog, 'creditTypes'>,
	pack: Pick<CreditPack, 'grants'>,
) {
	return Object.entries(pack.grants).map(([type, credits]) => ({
		type,
		label: catalog.creditTypes[type]?.label ?? type,
		credits,
		expiresAfterDays: catalog.creditTypes[type]?.expiresAfterDays ?? null,
	}))
}
