/**
 * @description What the billing plugin needs from its host, as ports: where billing accounts live
 * and who belongs to them (`BillingAccounts`), and who may use each capability billing guards
 * (`BillingAccess`). The host implements them over its own auth (Payload users, an organizations
 * plugin, an external identity provider), and the plugin's test host implements both over plain
 * collections. The plugin keeps them on the Payload config, so
 * billing code reaches them from any `payload` it is handed.
 */

import { invariant } from '@tenets/invariant'
import type { Access, CollectionSlug, Payload, PayloadRequest } from 'payload'
import { formatAdminURL } from 'payload/shared'

import type { AccountType, BillingCatalog } from '../index.js'
import type { BillingSlugs } from './slugs.js'
import type { SubscriptionProvider } from './subscription-provider.js'

/** @description An account as billing reads it. */
export interface Account {
	readonly id: string
	readonly name: string
	readonly type: AccountType
}

/** @description An account together with a member's role in it. */
export interface AccountMembership {
	readonly account: Account
	readonly role: string
	/** @description Whether the member may change the account's plan or buy credits for it. */
	readonly canManage: boolean
}

/** @description A billing user: who signs in and whose personal account pays by default. */
export interface BillingUser {
	readonly id: string
	readonly name: string
}

/** @description The signed-in caller and the account they selected, if any. */
export interface BillingSession {
	readonly user: BillingUser
	readonly activeAccountId: string | null
}

/** @description Where billing accounts live and who belongs to them. Ids are the host's, as text. */
export interface BillingAccounts {
	/** @description The collection billing relationships point at, such as `organizations`. */
	readonly slug: CollectionSlug
	readonly byId: (
		payload: Payload,
		accountId: string,
		req?: Partial<PayloadRequest>,
	) => Promise<Account | undefined>
	/** @description The user's personal account, created on first use; safe under races. */
	readonly personalFor: (payload: Payload, user: BillingUser) => Promise<Account>
	/** @description Every account the user belongs to, with their role. */
	readonly memberships: (payload: Payload, userId: string) => Promise<readonly AccountMembership[]>
	readonly membershipIn: (
		payload: Payload,
		userId: string,
		accountId: string,
	) => Promise<AccountMembership | undefined>
	/** @description A user by id, or undefined when there is none. */
	readonly userById: (payload: Payload, userId: string) => Promise<BillingUser | undefined>
	/** @description The signed-in caller of a request, or undefined when there is none. */
	readonly session: (payload: Payload, headers: Headers) => Promise<BillingSession | undefined>
}

/** @description Whether a request's caller holds a role; independent of Payload's access types. */
export type BillingRule = (req: PayloadRequest) => boolean | Promise<boolean>

/**
 * @description What billing guards, each a rule the host decides. Naming capabilities rather than
 * roles lets a host give finance refunds without the ledger, or support the ledger without refunds.
 */
export interface BillingAccess {
	/**
	 * @description Read billing records: the ledger, balances, payments, paid periods, packs and
	 * grants.
	 */
	readonly read: BillingRule
	/** @description Record a credit adjustment by hand, or reset a cached balance. */
	readonly adjust: BillingRule
	/** @description Create and edit credit packs and access grants. */
	readonly catalog: BillingRule
	/** @description Record a payment taken outside the app, or refund one. */
	readonly payments: BillingRule
	/** @description Debit credits for metered or priced work, and release reservations. */
	readonly usage: BillingRule
}

/**
 * @description Billing access from three roles: staff read and adjust, admins also manage the
 * catalog and payments, and the service account records usage.
 */
export function roleAccess(roles: {
	readonly staff: BillingRule
	readonly admin: BillingRule
	readonly service: BillingRule
}): BillingAccess {
	return {
		read: roles.staff,
		adjust: roles.staff,
		catalog: roles.admin,
		payments: roles.admin,
		usage: roles.service,
	}
}

/** @description A billing rule as a collection access function. */
export const accessFrom =
	(rule: BillingRule): Access =>
	async ({ req }) =>
		rule(req)

/** @description What billing collections are built from. */
export interface CollectionPorts {
	readonly accountsSlug: CollectionSlug
	readonly access: BillingAccess
	readonly slugs: BillingSlugs
	/** @description The admin navigation group billing collections appear under. */
	readonly group: string
}

/**
 * @description Marks a billing context. `Symbol.for` is shared across module copies, so a context one
 * copy of the plugin stored is recognized by another, as when Next bundles an admin view apart from
 * the config.
 */
const CONTEXT_BRAND = Symbol.for('payload-payments.context')

/** @description The ports and settings a running billing plugin holds; one per Payload config. */
export class BillingContext {
	public readonly [CONTEXT_BRAND] = true
	public readonly accounts: BillingAccounts
	public readonly access: BillingAccess
	public readonly slugs: BillingSlugs
	public readonly subscriptions: SubscriptionProvider | undefined
	public readonly catalog: BillingCatalog
	/** @description Where the billing endpoints are mounted under the API route, such as `/billing`. */
	public readonly basePath: string

	public constructor(
		accounts: BillingAccounts,
		access: BillingAccess,
		slugs: BillingSlugs,
		subscriptions: SubscriptionProvider | undefined,
		catalog: BillingCatalog,
		basePath = '/billing',
	) {
		this.accounts = accounts
		this.access = access
		this.slugs = slugs
		this.subscriptions = subscriptions
		this.catalog = catalog
		this.basePath = basePath
	}
}

/** @description Whether `value` is a billing context, from this copy of the plugin or another. */
const isBillingContext = (value: unknown): value is BillingContext =>
	typeof value === 'object' && value !== null && Reflect.get(value, CONTEXT_BRAND) === true

/** @description The key the plugin's context lives under in `config.custom`. */
export const CONTEXT_KEY = 'payloadPayments'

/** @description What holds a config: a Payload instance, or anything shaped like one's config. */
export interface ConfigHolder {
	readonly config: { readonly custom?: Record<string, unknown> | undefined }
}

/**
 * @description The billing ports of a Payload instance.
 *
 * @throws { InvariantError } When the billing plugin is not installed in its config.
 */
function contextOf(payload: ConfigHolder): BillingContext {
	const context: unknown = Reflect.get(payload.config.custom ?? {}, CONTEXT_KEY)
	invariant(isBillingContext(context), 'The billing plugin is not installed in this config.')
	return context
}

/** @description The catalog the billing plugin of a Payload instance was installed with. */
export const catalogOf = (payload: ConfigHolder): BillingCatalog => contextOf(payload).catalog

/** @description The accounts port of a Payload instance. */
export const accountsOf = (payload: ConfigHolder): BillingAccounts => contextOf(payload).accounts

/**
 * @description Tells billing's subscription provider that the host renamed an account, so its
 * customer at the provider keeps the account's name. Does nothing without a provider that cares.
 */
export async function accountRenamed(payload: Payload, accountId: string): Promise<void> {
	const { accounts, subscriptions } = contextOf(payload)
	const account =
		subscriptions?.accountRenamed === undefined
			? undefined
			: await accounts.byId(payload, accountId)
	if (account !== undefined) {
		await subscriptions?.accountRenamed?.(payload, account)
	}
}

/**
 * @description Where the host serves a billing route: Payload's API route plus the plugin's base
 * path, under the Next.js base path if there is one, on `origin` when given.
 */
export const billingUrl = (
	payload: Pick<Payload, 'config'>,
	path: `/${string}`,
	origin?: string,
): string =>
	// Not from a request's URL: Next.js strips its base path there.
	formatAdminURL({
		apiRoute: payload.config.routes.api,
		path: `/${contextOf(payload).basePath.replace(/^\/+/u, '')}${path}`,
		...(origin === undefined ? {} : { serverURL: origin }),
	})

/** @description The access port of a Payload instance's billing. */
export const accessOf = (payload: ConfigHolder): BillingAccess => contextOf(payload).access

/** @description The subscription provider of a Payload instance's billing, if any. */
export const subscriptionsOf = (payload: ConfigHolder): SubscriptionProvider | undefined =>
	contextOf(payload).subscriptions

/** @description The slugs the billing collections are installed under. */
export const slugsOf = (payload: ConfigHolder): BillingSlugs => contextOf(payload).slugs

/**
 * @description An id as relationships to a collection store it: a number when the collection uses
 * serial ids, the text otherwise (text and MongoDB ObjectId ids).
 *
 * @throws { InvariantError } When a serial-id collection is handed an id that is not an integer.
 */
export function relationIdFor(payload: Payload, collection: string, id: string): number | string {
	const type = payload.collections[collection]?.customIDType ?? payload.db.defaultIDType
	if (type !== 'number') {
		return id
	}
	const serial = Number(id)
	invariant(Number.isSafeInteger(serial), `Expected a serial ${collection} id, received ${id}.`)
	return serial
}

/** @description An account id as the account collection's relationships store it. */
export function accountRef(payload: Payload, accountId: string): number | string {
	return relationIdFor(payload, accountsOf(payload).slug, accountId)
}

/** @description Whether a request's caller is allowed by a rule. */
export async function allows(rule: BillingRule, req: PayloadRequest): Promise<boolean> {
	return rule(req)
}
