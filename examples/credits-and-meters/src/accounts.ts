/**
 * @description The host's implementation of billing's two ports. `accounts` tells billing where
 * accounts live, who belongs to them and who is signed in (here: Payload's own auth, one personal
 * account per user, created on first use). `access` decides who may use each billing capability,
 * built with `roleAccess` from the users' `role` field.
 */

import type { Payload } from 'payload'
import { roleAccess } from 'payload-payments/plugin'
import type { Account, BillingAccounts, BillingRule } from 'payload-payments/plugin'
import { z } from 'zod'

const id = z.union([z.number(), z.string()]).transform(String)
const accountDoc = z.object({ id, name: z.string(), ownerId: z.string() })
const userDoc = z.object({ id, email: z.string(), role: z.string().nullish() })

const toAccount = (document: unknown): Account & { readonly ownerId: string } => {
	const account = accountDoc.parse(document)
	return { id: account.id, name: account.name, ownerId: account.ownerId, type: 'personal' }
}

async function ownedBy(payload: Payload, userId: string) {
	const found = await payload.find({
		collection: 'accounts',
		depth: 0,
		limit: 1,
		overrideAccess: true,
		where: { ownerId: { equals: userId } },
	})
	return found.docs[0] === undefined ? undefined : toAccount(found.docs[0])
}

export const accounts: BillingAccounts = {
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
		const existing = await ownedBy(payload, user.id)
		if (existing !== undefined) {
			return existing
		}
		try {
			const created = await payload.create({
				collection: 'accounts',
				data: { name: user.name, ownerId: user.id },
				overrideAccess: true,
			})
			return toAccount(created)
		} catch (error) {
			// Two first requests raced; the unique owner let one through, so read the winner.
			const winner = await ownedBy(payload, user.id)
			if (winner === undefined) {
				throw error
			}
			return winner
		}
	},
	memberships: async (payload, userId) => {
		const account = await ownedBy(payload, userId)
		return account === undefined ? [] : [{ account, role: 'owner', canManage: true }]
	},
	membershipIn: async (payload, userId, accountId) => {
		const account = await ownedBy(payload, userId)
		return account?.id === accountId ? { account, role: 'owner', canManage: true } : undefined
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

/** @description Whether the caller's role is one of `roles`. */
const role =
	(...roles: readonly string[]): BillingRule =>
	(req) => {
		const parsed = userDoc.safeParse(req.user)
		return parsed.success && roles.includes(parsed.data.role ?? '')
	}

/** @description Staff read and adjust, admins also run the catalog and payments, the service debits. */
export const access = roleAccess({
	staff: role('staff', 'admin'),
	admin: role('admin'),
	service: role('service'),
})
