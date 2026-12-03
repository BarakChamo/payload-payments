/**
 * @description The host's own collections: users with a staff role (none for customers),
 * organizations that billing bills, and organization memberships with an owner or member role.
 * Billing owns none of these; it reaches them only through the accounts port in `ports.ts`.
 */

import type { CollectionConfig } from 'payload'

/** @description Staff roles; customers have `none`, and the service account runs metered work. */
export const STAFF_ROLES = ['none', 'support', 'finance', 'admin', 'service'] as const

export const Users: CollectionConfig = {
	slug: 'users',
	auth: true,
	admin: { useAsTitle: 'email' },
	fields: [
		{
			name: 'staffRole',
			type: 'select',
			options: [...STAFF_ROLES],
			defaultValue: 'none',
			required: true,
		},
	],
}

export const Organizations: CollectionConfig = {
	slug: 'organizations',
	admin: { useAsTitle: 'name' },
	fields: [{ name: 'name', type: 'text', required: true }],
}

export const OrganizationMembers: CollectionConfig = {
	slug: 'organization-members',
	fields: [
		{ name: 'organization', type: 'relationship', relationTo: 'organizations', required: true },
		// The member's user id as text, so the lookup is the same for serial and ObjectId ids.
		{ name: 'userId', type: 'text', required: true, index: true },
		{ name: 'role', type: 'select', options: ['owner', 'member'], required: true },
	],
}
