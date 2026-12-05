/**
 * @description Plan-choice helpers for a pricing or account screen: which catalog plans an account
 * may pick and in what state, whether its pending change can be undone, and what that change is.
 * Inputs are structural, only the fields each function reads, with optional fields accepting
 * `null`, so a GraphQL-parsed snapshot (nulls, selected fields only) works as well as the REST one.
 * Pure, safe in a browser or on a React Native background thread.
 */

/**
 * @description The catalog plan fields `planOptions` reads. `enrollment` is any string so a host
 * that types it loosely (a GraphQL `String`) still fits; only `'invite'` changes the state.
 */
export interface PlanOptionPlan {
	readonly key: string
	readonly accounts: readonly string[]
	readonly enrollment?: string | null | undefined
}

/** @description The account fields `planOptions` reads. */
export interface PlanOptionsAccount {
	readonly type: string
	readonly plan: string
	readonly canManage: boolean
	readonly scheduledChange?: { readonly plan: string } | null | undefined
	/** @description Plans the server allows a change to; absent from older servers. */
	readonly eligiblePlans?: readonly string[] | null | undefined
}

/**
 * @description How a plan stands for an account: `current` and `scheduled` are its plan now and
 * next, `invite` is by invitation only, `available` can be chosen, `blocked` cannot be (the server
 * refuses the move).
 */
export type PlanOptionState = 'current' | 'scheduled' | 'available' | 'invite' | 'blocked'

/** @description A catalog plan with its state for the account, and whether this viewer can pick it. */
export interface PlanOption<P extends PlanOptionPlan> {
	readonly plan: P
	readonly state: PlanOptionState
	/** @description `available` and the viewer can manage the account. */
	readonly choosable: boolean
}

/** @description The state of one plan for an account. */
function stateOf(account: PlanOptionsAccount, plan: PlanOptionPlan): PlanOptionState {
	if (plan.key === account.plan) {
		return 'current'
	}
	if (plan.key === account.scheduledChange?.plan) {
		return 'scheduled'
	}
	if (plan.enrollment === 'invite') {
		return 'invite'
	}
	// The server's `eligiblePlans` applies the transition rules the client catalog snapshot lacks;
	// an older server sends none, so every remaining plan is offered and the server still decides.
	if (account.eligiblePlans === null || account.eligiblePlans === undefined) {
		return 'available'
	}
	return account.eligiblePlans.includes(plan.key) ? 'available' : 'blocked'
}

/**
 * @description The catalog's plans for the account's type, in catalog order, each with its state.
 * Returns the caller's own plan objects.
 */
export function planOptions<P extends PlanOptionPlan>(
	account: PlanOptionsAccount,
	catalog: { readonly plans: readonly P[] },
): PlanOption<P>[] {
	return catalog.plans
		.filter((plan) => plan.accounts.includes(account.type))
		.map((plan) => {
			const state = stateOf(account, plan)
			return { plan, state, choosable: state === 'available' && account.canManage }
		})
}

/** @description The account fields `canUndoChange` reads. */
export interface UndoAccount {
	readonly canManage: boolean
	readonly scheduledChange?: { readonly plan: string } | null | undefined
	readonly cancelsAt?: string | null | undefined
}

/**
 * @description Whether the viewer can undo the account's pending change: a manager, with a
 * scheduled plan change to release or a cancellation to clear.
 */
export function canUndoChange(account: UndoAccount): boolean {
	return (
		account.canManage &&
		((account.scheduledChange !== null && account.scheduledChange !== undefined) ||
			typeof account.cancelsAt === 'string')
	)
}

/** @description The account fields `pendingChange` reads. */
export interface PendingAccount {
	readonly scheduledChange?:
		| { readonly plan: string; readonly effectiveAt: string }
		| null
		| undefined
	readonly cancelsAt?: string | null | undefined
}

/** @description A change waiting for its date: a switch to a plan, or the end of the subscription. */
export type PendingChange =
	| { readonly kind: 'switch'; readonly plan: string; readonly at: string }
	| { readonly kind: 'cancel'; readonly at: string }

/**
 * @description The account's pending change, or `null`. A scheduled plan change is a `switch`;
 * otherwise a `cancelsAt` date is a `cancel`. When both exist the switch wins.
 */
export function pendingChange(account: PendingAccount): PendingChange | null {
	const scheduled = account.scheduledChange
	if (scheduled !== null && scheduled !== undefined) {
		return { kind: 'switch', plan: scheduled.plan, at: scheduled.effectiveAt }
	}
	return typeof account.cancelsAt === 'string' ? { kind: 'cancel', at: account.cancelsAt } : null
}
