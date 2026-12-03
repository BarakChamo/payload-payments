/**
 * @description Billing's account rules over the host's accounts port: which accounts a user may
 * bill to (only the account types the catalog bills), who pays for a user's action (the named
 * account when they belong to it, otherwise their personal account), and who may manage one.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload, PayloadRequest } from 'payload'

import type { BillingCatalog } from '../index.js'
import { accountsOf } from './ports.js'
import type { Account, BillingUser } from './ports.js'

export type { Account } from './ports.js'

/** @description An account together with the caller's role in it. */
export interface Membership extends Account {
	readonly role: string
	readonly canManage: boolean
}

/** @description Why a payer could not be resolved. */
export interface PayerError {
	readonly code: 'NOT_A_MEMBER' | 'NO_BILLING_ACCOUNT'
	readonly message: string
}

/** @description An account by id, or undefined when it does not exist. */
export async function accountById(
	payload: Payload,
	accountId: string,
	req?: Partial<PayloadRequest>,
): Promise<Account | undefined> {
	return accountsOf(payload).byId(payload, accountId, req)
}

/** @description Every account the user belongs to that the catalog bills, with their role. */
export async function membershipsOf(
	payload: Payload,
	catalog: BillingCatalog,
	user: BillingUser,
): Promise<readonly Membership[]> {
	const accounts = accountsOf(payload)
	if (catalog.accounts.includes('personal')) {
		await accounts.personalFor(payload, user)
	}
	const memberships = await accounts.memberships(payload, user.id)
	return memberships
		.filter((membership) => catalog.accounts.includes(membership.account.type))
		.map(({ account, role, canManage: manages }) => ({
			id: account.id,
			name: account.name,
			type: account.type,
			role,
			canManage: manages,
		}))
}

/** @description The user's role in an account, or undefined when they are not a member. */
export async function membershipIn(payload: Payload, userId: string, accountId: string) {
	return accountsOf(payload).membershipIn(payload, userId, accountId)
}

/** @description Whether the user may change the account's plan or buy credits for it. */
export async function canManage(
	payload: Payload,
	userId: string,
	accountId: string,
): Promise<boolean> {
	const membership = await membershipIn(payload, userId, accountId)
	return membership?.canManage === true
}

/**
 * @description Who pays for a user's action: the named account when the user belongs to it,
 * otherwise their personal account. Fails when the catalog bills neither.
 */
export async function resolvePayer(
	payload: Payload,
	catalog: BillingCatalog,
	request: { readonly user: BillingUser; readonly accountId?: string | undefined },
): Promise<Result<Account, PayerError>> {
	if (request.accountId !== undefined) {
		const membership = await membershipIn(payload, request.user.id, request.accountId)
		if (membership === undefined) {
			return err({ code: 'NOT_A_MEMBER', message: 'The user does not belong to that account.' })
		}
		if (catalog.accounts.includes(membership.account.type)) {
			return ok(membership.account)
		}
		return err({ code: 'NO_BILLING_ACCOUNT', message: 'Select an eligible billing account.' })
	}
	if (!catalog.accounts.includes('personal')) {
		return err({ code: 'NO_BILLING_ACCOUNT', message: 'Choose a team to bill this to.' })
	}
	return ok(await accountsOf(payload).personalFor(payload, request.user))
}
