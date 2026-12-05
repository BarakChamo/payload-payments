/**
 * @description The billing Payload plugin: adds the billing collections (ledger, balances,
 * payments, credit packs, paid periods, access grants, customers, subscriptions), the `/billing/*`
 * endpoints with a notice route per provider, and a boot step that seeds credit packs, to a host
 * config. It keeps the host's collections, endpoints and `onInit`, and stores its ports under
 * `config.custom` so billing code can reach them from any Payload instance built from that config.
 * Every collection's slug and configuration, the endpoints' base path and the admin group are the
 * host's to change.
 */

import { invariant } from '@tenets/invariant'
import type { CollectionConfig, CollectionSlug, Config, Field, Plugin } from 'payload'

import type { BillingCatalog } from '../catalog.js'
import type { PaymentGateway } from '../gateway/index.js'
import type { CreditPackInput } from '../packs.js'
import { accessGrantCollection } from './access-grants.js'
import { chargedCollection } from './charges.js'
import type { CollectionCharge } from './charges.js'
import { balancesCollection, ledgerCollection } from './collection.js'
import { customersCollection } from './customers.js'
import type { ReconcileOptions } from './endpoint-support.js'
import { billingEndpoints } from './endpoints.js'
import { creditPackBoot } from './pack-seed.js'
import { creditPacksCollection } from './packs.js'
import { paidPeriodsCollection } from './paid-periods.js'
import { paymentsCollection } from './payment-records.js'
import type { FraudWarnings } from './payment-reviews.js'
import { BillingContext, CONTEXT_KEY } from './ports.js'
import type { BillingAccess, BillingAccounts, CollectionPorts } from './ports.js'
import type { RateSource } from './rates.js'
import { BILLING_COLLECTIONS, DEFAULT_SLUGS } from './slugs.js'
import type { BillingCollection, BillingSlugs } from './slugs.js'
import type { SubscriptionProvider } from './subscription-provider.js'
import { subscriptionsCollection } from './subscription-records.js'

/** @description How a host changes one billing collection. */
export interface BillingCollectionOptions {
	/** @description The slug to install the collection under; billing code follows it. */
	readonly slug?: CollectionSlug
	/**
	 * @description Changes billing's collection: admin settings, access, hooks, versions or extra
	 * fields. Keep billing's fields and hooks: compose with `defaults.hooks` rather than replacing
	 * it.
	 */
	readonly overrides?: (defaults: CollectionConfig) => CollectionConfig
}

/** @description How a host installs billing. */
export interface BillingPluginOptions {
	/** @description The product's catalog from `defineBilling`, code-owned credit packs included. */
	readonly catalog: BillingCatalog
	/** @description Where billing accounts live and who belongs to them. */
	readonly accounts: BillingAccounts
	/**
	 * @description Who may read billing records, adjust credits, manage the catalog, take payments
	 * and record usage.
	 */
	readonly access: BillingAccess
	/** @description Hosts a purchase may return to, `*` wildcards allowed. */
	readonly hosts: readonly string[]
	/** @description Bills subscriptions and overage; absent, every account is on the free plan. */
	readonly subscriptions?: SubscriptionProvider | undefined
	/**
	 * @description Credit-pack payment gateways (`payload-payments/gateway`), in the order a
	 * checkout picks among those that charge its currency. Staff-recorded `manual` payments need
	 * none.
	 */
	readonly payments?: readonly PaymentGateway[] | undefined
	/** @description Reconcile runs for payments whose notice never came, called by a scheduler. */
	readonly reconcile?: ReconcileOptions | undefined
	/** @description Exchange rates for a catalog that converts prices into further currencies. */
	readonly rates?: RateSource | undefined
	/** @description Admin-managed starter packs, created at boot when no stored pack holds their key. */
	readonly seedPacks?: readonly CreditPackInput[] | undefined
	/** @description Slugs and overrides for billing's collections, by name. */
	readonly collections?: Partial<Record<BillingCollection, BillingCollectionOptions>> | undefined
	/** @description Where the endpoints are mounted; `/billing` by default. */
	readonly endpoints?: { readonly basePath?: string | undefined } | undefined
	/** @description The admin navigation group; `Billing` by default. */
	readonly admin?:
		| {
				readonly group?: string | undefined
				/**
				 * @description Adds a Billing tab to the accounts collection's documents: the account
				 * overview from `payload-payments/admin`. Payload 4 only; off by default.
				 */
				readonly accountView?: boolean | undefined
		  }
		| undefined
	/**
	 * @description Host collections whose creates pay for their work, by slug. See
	 * `CollectionCharge`.
	 */
	readonly charges?: Readonly<Record<string, CollectionCharge>> | undefined
	/**
	 * @description What an early fraud warning from a payment gateway does to the payment it names:
	 * `log` (the default) tells an operator; `flag` also sets the payment's `review` to `flagged` for
	 * staff; `hold` also freezes the payment's unspent credits until staff release it. A warning
	 * about a charge billing did not sell is only logged.
	 */
	readonly fraudWarnings?: FraudWarnings | undefined
	/**
	 * @description Installs the collections (so the schema does not depend on this flag) but no
	 * endpoints and no pack seeding.
	 */
	readonly disabled?: boolean | undefined
}

/** @description The fields a layout field only arranges: rows, collapsibles and unnamed tabs. */
function laidOut(field: Field): readonly Field[] | undefined {
	if (field.type === 'row' || field.type === 'collapsible') {
		return field.fields
	}
	if (field.type === 'tabs') {
		return field.tabs.flatMap((tab) => ('name' in tab && tab.name ? [] : tab.fields))
	}
	return undefined
}

/**
 * @description A collection's fields at the top of its data, by name, looking through layout
 * fields. A field inside a named group or tab sits under that name, so it is not among them.
 */
function dataFields(fields: readonly Field[]): ReadonlyMap<string, Field> {
	return new Map(
		fields.flatMap((field): [string, Field][] => {
			const children = laidOut(field)
			if (children !== undefined) {
				return [...dataFields(children)]
			}
			return 'name' in field && field.type !== 'ui' ? [[field.name, field]] : []
		}),
	)
}

const isUnique = (field: Field | undefined) =>
	field !== undefined && 'unique' in field && field.unique

/** @description Hook kinds billing's collections use; each is re-applied after an override. */
const BILLING_HOOKS = ['beforeValidate', 'beforeChange'] as const

/** @description The host's hooks of one kind, then billing's, each once. */
const billingLast = <H>(host: readonly H[] | undefined, billing: readonly H[]): H[] => [
	...(host ?? []).filter((hook) => !billing.includes(hook)),
	...billing,
]

/**
 * @description A billing collection after the host's override. Billing's hooks run after the
 * host's whatever the override did with them, so what is stored is what billing checked.
 *
 * @throws { InvariantError } When the override changes the slug, drops a billing field (moving it
 *   into a named group or tab counts), or removes a unique constraint billing relies on.
 */
function overridden(
	name: BillingCollection,
	defaults: CollectionConfig,
	options: BillingCollectionOptions | undefined,
): CollectionConfig {
	const collection = options?.overrides?.(defaults) ?? defaults
	invariant(
		collection.slug === defaults.slug,
		`The ${name} override changed its slug; set collections.${name}.slug instead.`,
	)
	const billing = dataFields(defaults.fields)
	const kept = dataFields(collection.fields)
	const dropped = [...billing.keys()].filter((field) => !kept.has(field))
	invariant(
		dropped.length === 0,
		`The ${name} override dropped billing fields: ${dropped.join(', ')}.`,
	)
	const loosened = [...billing]
		.filter(([field, config]) => isUnique(config) && !isUnique(kept.get(field)))
		.map(([field]) => field)
	invariant(
		loosened.length === 0,
		`The ${name} override removed the unique constraint on: ${loosened.join(', ')}.`,
	)
	const hooks = defaults.hooks ?? {}
	invariant(
		Object.keys(hooks).every((kind) => (BILLING_HOOKS as readonly string[]).includes(kind)),
		`Billing's ${name} collection uses a hook kind the override check does not re-apply.`,
	)
	return {
		...collection,
		hooks: {
			...collection.hooks,
			...(hooks.beforeValidate === undefined
				? {}
				: { beforeValidate: billingLast(collection.hooks?.beforeValidate, hooks.beforeValidate) }),
			...(hooks.beforeChange === undefined
				? {}
				: { beforeChange: billingLast(collection.hooks?.beforeChange, hooks.beforeChange) }),
		},
	}
}

/** @description The installed slug of each billing collection. */
function slugsFrom(options: BillingPluginOptions['collections']): BillingSlugs {
	const slugs = Object.fromEntries(
		BILLING_COLLECTIONS.map((name) => [name, options?.[name]?.slug ?? DEFAULT_SLUGS[name]]),
	)
	return { ...DEFAULT_SLUGS, ...slugs }
}

/** @description Billing's collections, each after the host's override. */
function billingCollections(
	options: BillingPluginOptions,
	ports: CollectionPorts,
): CollectionConfig[] {
	const { catalog } = options
	const defaults: Record<BillingCollection, CollectionConfig> = {
		ledger: ledgerCollection(catalog, ports),
		balances: balancesCollection(ports),
		payments: paymentsCollection(ports),
		creditPacks: creditPacksCollection(catalog, ports),
		paidPeriods: paidPeriodsCollection(ports),
		accessGrants: accessGrantCollection(catalog, ports),
		customers: customersCollection(ports),
		subscriptions: subscriptionsCollection(ports),
	}
	return BILLING_COLLECTIONS.map((name) =>
		overridden(name, defaults[name], options.collections?.[name]),
	)
}

/**
 * @description The host's collections, each one `charges` names paying for its creates.
 *
 * @throws { InvariantError } When a charge names a collection the host does not have.
 */
function hostCollections(
	catalog: BillingCatalog,
	host: readonly CollectionConfig[],
	charges: readonly (readonly [string, CollectionCharge])[],
): CollectionConfig[] {
	const missing = charges.filter(([slug]) => !host.some((collection) => collection.slug === slug))
	invariant(
		missing.length === 0,
		`Charges name collections the config does not have: ${missing.map(([slug]) => slug).join(', ')}.`,
	)
	return host.map((collection) => {
		const charge = charges.find(([slug]) => slug === collection.slug)?.[1]
		return charge === undefined ? collection : chargedCollection(catalog, collection, charge)
	})
}

/** @description Where the account overview component is, for Payload's import map. */
const ACCOUNT_VIEW = 'payload-payments/admin#AccountBillingView'

/**
 * @description The accounts collection with a Billing tab on its documents.
 *
 * @throws { InvariantError } When the collection replaces its whole document view with `root`.
 */
function withBillingTab(collection: CollectionConfig): CollectionConfig {
	const admin = collection.admin ?? {}
	const components = admin.components ?? {}
	const views = components.views ?? {}
	const edit = views.edit ?? {}
	invariant(
		// `root?: never` on the other union member makes the check look redundant, but it is what narrows `edit`.
		// oxlint-disable-next-line typescript/no-unnecessary-condition
		!('root' in edit && edit.root !== undefined),
		'The accounts collection replaces its document view; add the billing tab yourself.',
	)
	return {
		...collection,
		admin: {
			...admin,
			components: {
				...components,
				views: {
					...views,
					edit: {
						...edit,
						billing: {
							Component: ACCOUNT_VIEW,
							path: '/billing',
							tab: { label: 'Billing', href: '/billing' },
						},
					},
				},
			},
		},
	}
}

/**
 * @description Installs billing into a Payload config.
 *
 * @example
 * 	buildConfig({
 * 		// ...the host's own config
 * 		plugins: [billingPlugin({ catalog, accounts, access, hosts: ['app.example.com'] })],
 * 	})
 *
 * @throws { InvariantError } When two payment gateways share a name or one is named `manual`, a
 *   seed pack is invalid, or a
 *   collection override changes a slug or drops a billing field.
 */
export function billingPlugin(options: BillingPluginOptions): Plugin {
	const { catalog, accounts, access } = options
	const gateways = options.payments ?? []
	const names = ['manual', ...gateways.map((gateway) => gateway.provider)]
	const repeated = names.filter((name, index) => names.indexOf(name) !== index)
	invariant(repeated.length === 0, `Payment provider names repeat: ${repeated.join(', ')}.`)
	const bootPacks = creditPackBoot(catalog, options.seedPacks ?? [])
	const slugs = slugsFrom(options.collections)
	const ports = {
		accountsSlug: accounts.slug,
		access,
		slugs,
		group: options.admin?.group ?? 'Billing',
	}
	const collections = billingCollections(options, ports)
	const disabled = options.disabled === true
	const charges = Object.entries(options.charges ?? {})
	const basePath = options.endpoints?.basePath ?? '/billing'
	return (config: Config): Config => ({
		...config,
		collections: [
			...hostCollections(catalog, config.collections ?? [], charges).map((collection) =>
				options.admin?.accountView === true && collection.slug === accounts.slug
					? withBillingTab(collection)
					: collection,
			),
			...collections,
		],
		endpoints: [
			...(config.endpoints ?? []),
			...(disabled
				? []
				: billingEndpoints({
						catalog,
						access,
						basePath,
						hosts: options.hosts,
						subscriptions: options.subscriptions,
						gateways,
						rates: options.rates,
						reconcile: options.reconcile,
						fraudWarnings: options.fraudWarnings,
					})),
		],
		custom: {
			...config.custom,
			[CONTEXT_KEY]: new BillingContext(
				accounts,
				access,
				slugs,
				options.subscriptions,
				options.catalog,
				basePath,
			),
		},
		onInit: async (payload) => {
			await config.onInit?.(payload)
			if (!disabled) {
				await bootPacks(payload)
			}
		},
	})
}
