/**
 * @description Billing's Stripe customer portal configuration: found by the catalog id kept in its
 * metadata, created or updated by the catalog sync, and looked up when the portal opens. Plan
 * changes go through billing's quote flow, so the portal never offers its own plan switching.
 */

import type { Stripe } from 'stripe'

import type { BillingCatalog } from '../index.js'

/** @description How the sync configures the customer portal; `false` leaves it alone. */
export type StripePortalOptions =
	| false
	| { readonly cancellation?: 'at_period_end' | 'off' | undefined }

const METADATA_KEY = 'billing_catalog'

/**
 * @description The id of the active portal configuration the sync keeps for a catalog, found by its
 * `billing_catalog` metadata; `undefined` when there is none. Configurations of other catalogs, and
 * those made by hand, are never matched.
 */
async function findPortalConfiguration(
	stripe: Stripe,
	catalogId: string,
): Promise<string | undefined> {
	const configurations = await stripe.billingPortal.configurations
		.list({ active: true, limit: 100 })
		.autoPagingToArray({ limit: 1000 })
	return configurations.find(
		(configuration) => configuration.metadata?.[METADATA_KEY] === catalogId,
	)?.id
}

/**
 * @description Creates billing's portal configuration, or updates the one already tagged with the
 * catalog id, and answers its id. Never deletes or deactivates a configuration.
 */
export async function syncPortalConfiguration(
	stripe: Stripe,
	catalog: BillingCatalog,
	cancellation: 'at_period_end' | 'off',
): Promise<string> {
	const features = {
		invoice_history: { enabled: true },
		payment_method_update: { enabled: true },
		subscription_cancel:
			cancellation === 'off'
				? { enabled: false }
				: { enabled: true, mode: 'at_period_end' as const, proration_behavior: 'none' as const },
		subscription_update: { enabled: false },
	}
	const existing = await findPortalConfiguration(stripe, catalog.id)
	if (existing !== undefined) {
		const updated = await stripe.billingPortal.configurations.update(existing, { features })
		return updated.id
	}
	const created = await stripe.billingPortal.configurations.create({
		features,
		metadata: { [METADATA_KEY]: catalog.id },
		name: `${catalog.id} billing`,
	})
	return created.id
}

/**
 * @description Resolves the portal configuration `openPortal` passes: the explicit setting, or the
 * one the sync tagged, looked up once per call site. A miss is remembered too, with one warning; a
 * failed lookup is not, so the next portal retries. A failure never blocks the portal.
 */
export function portalConfigurationResolver(input: {
	readonly stripe: Stripe
	readonly catalogId: string
	readonly configured?: string | undefined
}): (logger: { warn: (message: string) => void }) => Promise<string | undefined> {
	const { stripe, catalogId, configured } = input
	let lookup: Promise<string | undefined> | undefined
	return async (logger) => {
		if (configured !== undefined) {
			return configured
		}
		if (lookup === undefined) {
			const pending = findPortalConfiguration(stripe, catalogId).then((found) => {
				if (found === undefined) {
					logger.warn(
						`No Stripe portal configuration for catalog ${catalogId}; run syncStripeCatalog to create one. Stripe's default applies.`,
					)
				}
				return found
			})
			lookup = pending
			pending.catch(() => {
				lookup = undefined
			})
		}
		let found: string | undefined
		try {
			found = await lookup
		} catch {
			// A failed lookup leaves Stripe's default configuration in place.
		}
		return found
	}
}
