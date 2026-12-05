/**
 * @description The test host's accounts port over plain collections: `accounts` (personal ones name
 * the user in `personalFor`) and `account-members` with a role per member. Users sign in by the
 * `x-test-user` header and pick an account with `x-test-account`.
 */

import type { Payload } from 'payload'
import { z } from 'zod'

import { relationIdFor } from '../ports.js'
import type { Account, AccountMembership, BillingAccounts } from '../ports.js'

/** @description The header naming the signed-in user's id. */
export const USER_HEADER = 'x-test-user'
/** @description The header naming the account the signed-in user selected. */
export const ACCOUNT_HEADER = 'x-test-account'

const MANAGER_ROLES = new Set(['owner', 'admin'])

const idSchema = z.union([z.number(), z.string()]).transform(String)
const accountDoc = z.object({
	id: idSchema,
	name: z.string(),
	personalFor: z.string().nullish(),
})
const memberDoc = z.object({ account: z.unknown(), role: z.string() })
const userDoc = z.object({ id: idSchema, name: z.string().nullish(), role: z.string().nullish() })

function toAccount(document: unknown): Account {
	const account = accountDoc.parse(document)
	return {
		id: account.id,
		name: account.name,
		type: account.personalFor === null || account.personalFor === undefined ? 'team' : 'personal',
	}
}

function toMembership(document: unknown): AccountMembership {
	const member = memberDoc.parse(document)
	return {
		account: toAccount(member.account),
		role: member.role,
		canManage: MANAGER_ROLES.has(member.role),
	}
}

async function findAccount(payload: Payload, field: string, value: string) {
	const found = await payload.find({
		collection: 'accounts',
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { [field]: { equals: value } },
	})
	return found.docs[0] === undefined ? undefined : toAccount(found.docs[0])
}

async function members(payload: Payload, where: Record<string, { equals: string }>) {
	const found = await payload.find({
		collection: 'account-members',
		depth: 1,
		limit: 0,
		pagination: false,
		overrideAccess: true,
		where,
	})
	return found.docs.map(toMembership)
}

/** @description The accounts port over the test host's `accounts` and `account-members`. */
export const testAccounts: BillingAccounts = {
	slug: 'accounts',
	byId: async (payload, accountId, req) => {
		const found = await payload.find({
			...(req === undefined ? {} : { req }),
			collection: 'accounts',
			depth: 0,
			limit: 1,
			overrideAccess: true,
			where: { id: { equals: accountId } },
		})
		return found.docs[0] === undefined ? undefined : toAccount(found.docs[0])
	},
	personalFor: async (payload, user) => {
		const existing = await findAccount(payload, 'personalFor', user.id)
		if (existing !== undefined) {
			return existing
		}
		try {
			const account = await payload.create({
				collection: 'accounts',
				data: { name: user.name, personalFor: user.id },
				overrideAccess: true,
			})
			await payload.create({
				collection: 'account-members',
				data: {
					account: account.id,
					user: relationIdFor(payload, 'users', user.id),
					role: 'owner',
				},
				overrideAccess: true,
			})
			return toAccount(account)
		} catch (error) {
			// A concurrent first request created it; the unique `personalFor` decided the race.
			const winner = await findAccount(payload, 'personalFor', user.id)
			if (winner === undefined) {
				throw error
			}
			return winner
		}
	},
	memberships: async (payload, userId) => members(payload, { user: { equals: userId } }),
	membershipIn: async (payload, userId, accountId) => {
		const [membership] = await members(payload, {
			user: { equals: userId },
			account: { equals: accountId },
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
		return user === null ? undefined : { id: userId, name: userDoc.parse(user).name ?? '' }
	},
	session: async (payload, headers) => {
		const id = headers.get(USER_HEADER)
		const user = id === null ? undefined : await testAccounts.userById(payload, id)
		return user === undefined ? undefined : { user, activeAccountId: headers.get(ACCOUNT_HEADER) }
	},
}
