/** @description Session-scoped billing hooks. Each provider owns one snapshot for all subscribers. */
'use client'

import { invariant } from '@tenets/invariant'
import type { Result } from '@tenets/result'
import {
	createContext,
	createElement,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from 'react'
import type { ReactNode } from 'react'

import type { AccountsResponse } from './http.js'
import { snapshotReader } from './snapshot.js'

/**
 * @description An account read as the provider holds it: the accounts, or why they could not be
 * read.
 */
export type BillingSnapshot<T extends AccountsResponse> = Result<T, { readonly message: string }>
interface BillingState<T extends AccountsResponse> {
	readonly snapshot: BillingSnapshot<T> | undefined
	readonly refresh: () => Promise<void>
}

function nextChange(billing: AccountsResponse) {
	const dates = billing.accounts.flatMap((account) => [
		account.periodEnd,
		...(account.accessGrants ?? []).map((grant) => grant.expiresAt),
		account.trialEnd,
		account.cancelsAt,
		account.paidThrough,
		account.scheduledChange?.effectiveAt,
		...Object.values(account.actions).map((action) => action.resetsAt),
	])
	const now = Date.now()
	const upcoming = dates.flatMap((value) =>
		typeof value === 'string' && Date.parse(value) > now ? [Date.parse(value) - now] : [],
	)
	return Math.min(...upcoming, 86_400_000)
}

/** @description What a `BillingProvider` takes. */
export interface BillingProviderProps<T extends AccountsResponse> {
	readonly children?: ReactNode
	/**
	 * @description A snapshot the server already read for this request, such as `getAccounts` through
	 * `forwardingFetch`: the first render shows it, and the provider skips its mount-time load.
	 */
	readonly initial?: BillingSnapshot<T> | undefined
}

/** @description Bind once to the product's read operation and action keys. Mount per signed-in user. */
export function createBillingHooks<
	T extends AccountsResponse,
	Meter extends T['catalog']['meters'][number]['key'],
>(load: () => Promise<BillingSnapshot<T>>, keys: readonly Meter[]) {
	const Context = createContext<BillingState<T> | null>(null)
	function BillingProvider({ children, initial }: BillingProviderProps<T>) {
		const [snapshot, setSnapshot] = useState<BillingSnapshot<T> | undefined>(initial)
		const refresh = useMemo(() => snapshotReader(load, setSnapshot), [])
		// A seeded snapshot is fresh: the first mount uses it rather than loading again.
		const seeded = useRef(initial !== undefined)
		useEffect(() => {
			if (seeded.current) {
				seeded.current = false
			} else {
				void refresh()
			}
			const focused = () => {
				void refresh()
			}
			window.addEventListener('focus', focused)
			return () => {
				window.removeEventListener('focus', focused)
			}
		}, [refresh])
		useEffect(() => {
			const timer =
				snapshot?.ok === true
					? setTimeout(() => {
							void refresh()
						}, nextChange(snapshot.value))
					: undefined
			return () => {
				clearTimeout(timer)
			}
		}, [refresh, snapshot])
		return createElement(Context.Provider, { value: { snapshot, refresh } }, children)
	}
	function useBillingAccount() {
		const state = useContext(Context)
		invariant(state, 'Billing hooks require a BillingProvider.')
		const billing = state.snapshot?.ok === true ? state.snapshot.value : undefined
		const payer = billing?.accounts.find((account) => account.id === billing.payerId)
		return {
			...state,
			billing,
			payer,
			credits: payer?.spendableCredits ?? 0,
		}
	}
	function useBillingAction(key: Meter) {
		invariant(keys.includes(key), 'Use a declared product action.')
		const { billing, payer } = useBillingAccount()
		const meter = billing?.catalog.meters.find((item) => item.key === key)
		return { meter, access: payer?.actions[key] }
	}
	function useBillingFeature(key: keyof NonNullable<T['accounts'][number]['features']> & string) {
		const { payer } = useBillingAccount()
		return payer?.features?.[key] === true
	}
	function useBillingLimit(key: keyof T['accounts'][number]['limits'] & string) {
		return useBillingAccount().payer?.limits[key]
	}
	return {
		BillingProvider,
		useBillingAccount,
		useBillingAction,
		useBillingFeature,
		useBillingLimit,
	}
}
