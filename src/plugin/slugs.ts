/**
 * @description The billing collections, their default slugs and ledger row kinds, kept in a leaf
 * module to avoid import cycles. A host renames any collection through the plugin's options;
 * billing code reads the installed slugs through `slugsOf`, never these defaults.
 */

import type { CollectionSlug } from 'payload'

/** @description Every collection the plugin adds, by the name its options use. */
export const BILLING_COLLECTIONS = [
	'ledger',
	'balances',
	'payments',
	'creditPacks',
	'paidPeriods',
	'accessGrants',
	'customers',
	'subscriptions',
] as const

/** @description A billing collection, by the name the plugin's options use. */
export type BillingCollection = (typeof BILLING_COLLECTIONS)[number]

/** @description The slug each billing collection is installed under. */
export type BillingSlugs = Readonly<Record<BillingCollection, CollectionSlug>>

/** @description The slugs billing uses when the host names none. */
export const DEFAULT_SLUGS: BillingSlugs = {
	ledger: 'billing-ledger',
	balances: 'billing-balances',
	payments: 'billing-payments',
	creditPacks: 'billing-credit-packs',
	paidPeriods: 'billing-paid-periods',
	accessGrants: 'billing-access-grants',
	customers: 'billing-customers',
	subscriptions: 'billing-subscriptions',
}

/** @description Every kind of ledger row; see `EntryKind` in `payload-payments`. */
export const ENTRY_KINDS = [
	'usage',
	'purchase',
	'adjustment',
	'spend',
	'expiry',
	'reversal',
	'dispute',
	'review',
] as const
