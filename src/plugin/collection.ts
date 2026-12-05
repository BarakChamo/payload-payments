/**
 * @description The billing collections. The credit ledger is the system of record: one row per
 * usage, spend, purchase, adjustment, expiry, reversal or dispute, appended and never changed. Each
 * row an account's balance depends on takes the account's next `sequence`, so the rows fold in one
 * order (`payload-payments`'s `project`). The balance snapshot is a cache of that fold, rebuilt
 * from the ledger whenever it is missing, stale or written under a different catalog.
 */

import type { CollectionConfig } from 'payload'

import type { BillingCatalog } from '../index.js'
import { withoutAuthorship } from './authorship.js'
import { accessFrom } from './ports.js'
import type { CollectionPorts } from './ports.js'
import { ENTRY_KINDS } from './slugs.js'
import { prepareStaffEntry } from './staff-entries.js'

/** @description What a reversal row records as its reason. */
const REVERSAL_CAUSES = { refund: 'Refund', chargeback: 'Chargeback' }

/**
 * @description Rows are only ever appended. Staff add adjustments in the admin UI, which a hook
 * turns into a lot (credits in) or draws (credits out) at the account's next sequence; the runtime
 * adds the rest.
 */
export function ledgerCollection(
	catalog: BillingCatalog,
	ports: CollectionPorts,
): CollectionConfig {
	return {
		slug: ports.slugs.ledger,
		access: {
			create: accessFrom(ports.access.adjust),
			delete: () => false,
			read: accessFrom(ports.access.read),
			update: () => false,
		},
		admin: {
			defaultColumns: ['account', 'kind', 'reason', 'credits', 'meter', 'quantity', 'createdAt'],
			group: ports.group,
		},
		hooks: {
			beforeChange: [
				async ({ data, operation, req }) =>
					operation === 'create' && req.context['billingRuntime'] !== true
						? prepareStaffEntry(req, catalog, data)
						: data,
			],
		},
		indexes: [{ fields: ['account', 'sequence'] }],
		fields: [
			{
				name: 'account',
				type: 'relationship',
				index: true,
				relationTo: ports.accountsSlug,
				required: true,
			},
			{
				name: 'kind',
				type: 'select',
				defaultValue: 'adjustment',
				options: [...ENTRY_KINDS],
				required: true,
			},
			// Retries carry the same key; the unique index turns a repeat into a no-op.
			{
				name: 'key',
				type: 'text',
				defaultValue: () => crypto.randomUUID(),
				required: true,
				unique: true,
			},
			// The account's position; `revision` (`<account>#<sequence>`) makes each position unique.
			{ name: 'sequence', type: 'number', required: true, admin: { readOnly: true } },
			{ name: 'revision', type: 'text', required: true, unique: true, admin: { readOnly: true } },
			{ name: 'operation', type: 'text', index: true },
			// A reservation's expiry and failure policy; an extension's new expiry.
			{ name: 'reservedUntil', type: 'date', admin: { readOnly: true } },
			{ name: 'onFailure', type: 'text', admin: { readOnly: true } },
			{ name: 'meter', type: 'text' },
			{ name: 'quantity', type: 'number', defaultValue: 0 },
			{ name: 'period', type: 'text', index: true },
			{ name: 'included', type: 'number', defaultValue: 0 },
			{ name: 'periodCredits', type: 'number', defaultValue: 0 },
			{ name: 'purchasedCredits', type: 'number', defaultValue: 0 },
			{ name: 'overage', type: 'number', defaultValue: 0 },
			// Purchases and adjustments: credits added (negative to remove). Spends: their cost.
			{ name: 'credits', type: 'number', defaultValue: 0 },
			// Staff input for an adjustment's lot; the hook moves them into `lots`. Text rather than a
			// Select, because the options are the product's: a select would type them per product.
			{
				name: 'creditType',
				type: 'text',
				admin: { description: `One of: ${Object.keys(catalog.creditTypes).join(', ')}` },
				validate: (value: unknown) =>
					value === null ||
					value === undefined ||
					(typeof value === 'string' && Object.hasOwn(catalog.creditTypes, value)) ||
					'Choose a credit type this catalog issues.',
			},
			{ name: 'expiresAt', type: 'date' },
			// Why credits came in, or for a reversal what caused it.
			{
				name: 'reason',
				type: 'text',
				admin: { description: `One of: ${Object.keys(catalog.reasons).join(', ')}` },
				validate: (value: unknown) =>
					value === null ||
					value === undefined ||
					(typeof value === 'string' &&
						(Object.hasOwn(catalog.reasons, value) || Object.hasOwn(REVERSAL_CAUSES, value))) ||
					'Choose a reason this catalog declares.',
			},
			// The lots a credit-in row issues and the lots a debit drew from, as the fold reads them.
			{ name: 'lots', type: 'json', admin: { readOnly: true } },
			{ name: 'draws', type: 'json', admin: { readOnly: true } },
			{ name: 'payment', type: 'text', index: true },
			{ name: 'debt', type: 'number', defaultValue: 0 },
			{ name: 'dispute', type: 'select', options: ['opened', 'won', 'lost'] },
			{ name: 'review', type: 'select', options: ['held', 'released'] },
			{ name: 'offer', type: 'text' },
			{ name: 'label', type: 'text' },
			{ name: 'issuedBy', type: 'text', admin: { readOnly: true } },
			{ name: 'note', type: 'text' },
		],
		// The ledger is its own history: rows never change, so drafts, versions and authorship add nothing.
		versions: false,
		...withoutAuthorship,
	}
}

/**
 * @description One cached fold per account; safe to delete, the next read rebuilds it. Staff read or
 * drop it; only billing writes it.
 */
export function balancesCollection(ports: CollectionPorts): CollectionConfig {
	return {
		slug: ports.slugs.balances,
		access: {
			create: () => false,
			delete: accessFrom(ports.access.adjust),
			read: accessFrom(ports.access.read),
			update: () => false,
		},
		admin: { group: ports.group, defaultColumns: ['account', 'sequence', 'updatedAt'] },
		fields: [
			{
				name: 'account',
				type: 'relationship',
				relationTo: ports.accountsSlug,
				required: true,
				unique: true,
			},
			{ name: 'sequence', type: 'number', required: true },
			// Identifies the catalog rules the fold ran under; a mismatch discards the snapshot.
			{ name: 'fingerprint', type: 'text', required: true },
			{ name: 'state', type: 'json', required: true },
		],
		versions: false,
		...withoutAuthorship,
	}
}
