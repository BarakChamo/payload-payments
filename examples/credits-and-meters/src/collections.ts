/**
 * @description The host's own collections: users who sign in with Payload's email and password auth
 * and carry a role, and one personal billing account per user. Billing adds its collections beside
 * these and points its relationships at `accounts`.
 */

import type { CollectionConfig } from 'payload'

/** @description The roles this host gives users; billing reads them through its access rules. */
export const ROLES = ['user', 'staff', 'admin', 'service'] as const

export const Users: CollectionConfig = {
	slug: 'users',
	auth: true,
	admin: { useAsTitle: 'email' },
	fields: [
		{ name: 'role', type: 'select', options: [...ROLES], defaultValue: 'user', required: true },
	],
}

export const Accounts: CollectionConfig = {
	slug: 'accounts',
	admin: { useAsTitle: 'name' },
	fields: [
		{ name: 'name', type: 'text', required: true },
		// The owner's user id as text, so the same lookup works for serial and ObjectId ids.
		{ name: 'ownerId', type: 'text', required: true, unique: true, index: true },
	],
}
