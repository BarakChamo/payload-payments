/**
 * @description Billing's two ports over this host's organizations and staff roles. Accounts are
 * organizations (billing's `team` accounts): members belong through `organization-members`, and
 * owners may buy for the organization. Access is written capability by capability rather than with
 * `roleAccess`: support may read billing records but change nothing, finance adjusts credits and
 * takes payments, admins run the catalog, and only the service account records usage.
 */

import type { Payload } from 'payload'
import type {
	Account,
	AccountMembership,
	BillingAccess,
	BillingAccounts,
	BillingRule,
} from 'payload-payments/plugin'
import { z } from 'zod'

const id = z.union([z.number(), z.string()]).transform(String)
const organizationDoc = z.object({ id, name: z.string() })
const memberDoc = z.object({ organization: z.unknown(), role: z.string() })
const userDoc = z.object({ id, email: z.string(), staffRole: z.string().nullish() })

const toAccount = (document: unknown): Account => {
	const organization = organizationDoc.parse(document)
	return { id: organization.id, name: organization.name, type: 'team' }
}

const toMembership = (document: unknown): AccountMembership => {
	const member = memberDoc.parse(document)
	return {
		account: toAccount(member.organization),
		role: member.role,
		canManage: member.role === 'owner',
	}
}

async function membersWhere(payload: Payload, where: Record<string, { equals: string }>) {
	const found = await payload.find({
		collection: 'organization-members',
		depth: 1,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		where,
	})
	return found.docs.map(toMembership)
}

export const organizationAccounts: BillingAccounts = {
	slug: 'organizations',
	byId: async (payload, accountId, req) => {
		const found = await payload.find({
			...(req === undefined ? {} : { req }),
			collection: 'organizations',
			depth: 0,
			limit: 1,
			overrideAccess: true,
			where: { id: { equals: accountId } },
		})
		return found.docs[0] === undefined ? undefined : toAccount(found.docs[0])
	},
	// The catalog bills organizations only, so billing never asks for a personal account.
	personalFor: async () => {
		throw new Error('This host bills organizations only.')
	},
	memberships: async (payload, userId) => membersWhere(payload, { userId: { equals: userId } }),
	membershipIn: async (payload, userId, accountId) => {
		const [membership] = await membersWhere(payload, {
			userId: { equals: userId },
			organization: { equals: accountId },
		})
		return membership
	},
	userById: async (payload, userId) => {
		const user = await payload.findByID({
			collection: 'users',
			id: userId,
			depth: 0,
			disableErrors: true,
			overrideAccess: true,
		})
		return user === null ? undefined : { id: userId, name: userDoc.parse(user).email }
	},
	session: async (payload, headers) => {
		const { user } = await payload.auth({ headers })
		const signedIn = user === null ? undefined : userDoc.parse(user)
		return signedIn === undefined
			? undefined
			: { user: { id: signedIn.id, name: signedIn.email }, activeAccountId: null }
	},
}

/** @description Whether the caller's staff role is one of `roles`. */
const staff =
	(...roles: readonly string[]): BillingRule =>
	(req) => {
		const parsed = userDoc.safeParse(req.user)
		return parsed.success && roles.includes(parsed.data.staffRole ?? 'none')
	}

export const staffAccess: BillingAccess = {
	read: staff('support', 'finance', 'admin'),
	adjust: staff('finance'),
	catalog: staff('admin'),
	payments: staff('finance'),
	usage: staff('service'),
}
