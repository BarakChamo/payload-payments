/**
 * @description The dev app's accounts and access ports. It keeps the testing kit's plain account
 * collections, and signs users in with Payload's own email and password auth: the session comes
 * from `payload.auth`, so the admin's cookie and API keys both work.
 */

import type { CollectionConfig, PayloadRequest } from 'payload'
import { roleAccess } from 'payload-payments/plugin'
import type { BillingAccess, BillingAccounts } from 'payload-payments/plugin'
import { testAccounts } from 'payload-payments/plugin/testing'
import { z } from 'zod'

const ROLES = ['user', 'admin', 'service'] as const

const userDoc = z.object({
	id: z.union([z.number(), z.string()]).transform(String),
	name: z.string().nullish(),
	role: z.string().nullish(),
})

/** @description Users with email and password auth and a billing role. */
export const Users: CollectionConfig = {
	slug: 'users',
	admin: { useAsTitle: 'email' },
	auth: true,
	fields: [
		{ name: 'name', type: 'text' },
		{
			name: 'role',
			type: 'select',
			options: [...ROLES],
			defaultValue: 'user',
			required: true,
			saveToJWT: true,
		},
	],
}

/** @description Accounts: personal ones name their user in `personalFor`; the rest are teams. */
export const Accounts: CollectionConfig = {
	slug: 'accounts',
	admin: { useAsTitle: 'name' },
	fields: [
		{ name: 'name', type: 'text', required: true },
		{ name: 'personalFor', type: 'text', unique: true },
	],
}

/** @description Who belongs to which account, and in what role. */
export const AccountMembers: CollectionConfig = {
	slug: 'account-members',
	fields: [
		{ name: 'account', type: 'relationship', relationTo: 'accounts', required: true },
		{ name: 'user', type: 'relationship', relationTo: 'users', required: true },
		{ name: 'role', type: 'text', required: true },
	],
}

/** @description The accounts port: the testing kit's collections, with Payload's session. */
export const devAccounts: BillingAccounts = {
	...testAccounts,
	session: async (payload, headers) => {
		const { user } = await payload.auth({ headers })
		const parsed = user === null ? undefined : userDoc.parse(user)
		return parsed === undefined
			? undefined
			: {
					user: { id: parsed.id, name: parsed.name ?? '' },
					activeAccountId: headers.get('x-billing-account'),
				}
	},
}

const roleOf = (req: PayloadRequest) =>
	req.user === null ? undefined : userDoc.safeParse(req.user).data?.role

/** @description Staff are admins and services; only admins change the catalog and adjust balances. */
export const devAccess: BillingAccess = roleAccess({
	staff: (req) => ['admin', 'service'].includes(roleOf(req) ?? ''),
	admin: (req) => roleOf(req) === 'admin',
	service: (req) => roleOf(req) === 'service',
})
