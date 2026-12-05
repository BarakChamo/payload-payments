/**
 * @description Whether the account snapshot (`GET <base>/accounts`) allows an action, so a UI can
 * hide or disable it before asking the server. One unit of a meter takes the server's own answer;
 * more units add today's limit, the allowance and the credits, as the server allocates them. The
 * server still decides: this is for display. Pure, safe in a browser.
 */

/** @description What a gate asks: a feature, one of some plans, or units of a meter. */
export type GateCheck =
	| { readonly feature: string }
	| { readonly plan: readonly string[] }
	| { readonly meter: string; readonly quantity?: number }

/** @description Why a gate refused. */
export type GateReason =
	| 'FEATURE_LOCKED'
	| 'PLAN_REQUIRED'
	| 'QUOTA_EXHAUSTED'
	| 'INSUFFICIENT_CREDITS'
	| 'UNKNOWN_METER'
	| 'NO_ACCOUNT'

/** @description A gate's answer. */
export type GateResult =
	| { readonly allowed: true }
	| { readonly allowed: false; readonly reason: GateReason }

/** @description The parts of the account snapshot a gate reads. */
export interface GateSnapshot {
	readonly payerId: string | null
	readonly catalog: {
		readonly meters: readonly { readonly key: string; readonly credits: number }[]
	}
	readonly accounts: readonly {
		readonly id: string
		readonly plan: string
		readonly features?: Readonly<Record<string, boolean>> | undefined
		readonly accessGrants?:
			| readonly { readonly plan: string; readonly expiresAt: string }[]
			| undefined
		readonly actions: Readonly<
			Record<string, { readonly code: string; readonly dailyRemaining: number | null }>
		>
		readonly remaining: { readonly meters: Readonly<Record<string, number>> }
		readonly spendableCredits: number
	}[]
}

const allowed: GateResult = { allowed: true }
const refused = (reason: GateReason): GateResult => ({ allowed: false, reason })

const SERVER_REASONS: ReadonlySet<string> = new Set([
	'FEATURE_LOCKED',
	'QUOTA_EXHAUSTED',
	'INSUFFICIENT_CREDITS',
])

/** @description Whether a server availability code is one a gate reports as it is. */
const isServerReason = (code: string): code is GateReason => SERVER_REASONS.has(code)

/** @description Whether the account (the payer by default) may do what `check` asks, at `now`. */
export function gate(
	snapshot: GateSnapshot,
	check: GateCheck,
	accountId: string | null = snapshot.payerId,
	now: Date = new Date(),
): GateResult {
	const account = snapshot.accounts.find((candidate) => candidate.id === accountId)
	if (account === undefined) {
		return refused('NO_ACCOUNT')
	}
	if ('feature' in check) {
		return account.features?.[check.feature] === true ? allowed : refused('FEATURE_LOCKED')
	}
	if ('plan' in check) {
		const granted = (account.accessGrants ?? []).some(
			(grant) => check.plan.includes(grant.plan) && Date.parse(grant.expiresAt) > now.getTime(),
		)
		return check.plan.includes(account.plan) || granted ? allowed : refused('PLAN_REQUIRED')
	}
	const action = account.actions[check.meter]
	const meter = snapshot.catalog.meters.find((candidate) => candidate.key === check.meter)
	if (action === undefined || meter === undefined) {
		return refused('UNKNOWN_METER')
	}
	if (action.code !== 'AVAILABLE') {
		return refused(isServerReason(action.code) ? action.code : 'FEATURE_LOCKED')
	}
	const quantity = check.quantity ?? 1
	if (action.dailyRemaining !== null && action.dailyRemaining < quantity) {
		return refused('QUOTA_EXHAUSTED')
	}
	const beyondAllowance = Math.max(0, quantity - (account.remaining.meters[check.meter] ?? 0))
	return beyondAllowance * meter.credits > account.spendableCredits
		? refused('INSUFFICIENT_CREDITS')
		: allowed
}
