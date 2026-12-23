/**
 * @description `payload-payments/admin`: the account billing overview for Payload 4's admin, a tab
 * on the host's accounts collection that `billingPlugin({ admin: { accountView: true } })`
 * registers. Staff `access.read` allows see the account's plan and subscription, balances by credit
 * type, held reservations (with a release button), newest ledger rows and payments (a flagged or
 * held payment shows its review with a release button), with links to the full lists and to record
 * an adjustment. React server component; needs `react` and Payload 4.
 */

import type { Payload, PayloadRequest } from 'payload'
import { formatAdminURL } from 'payload/shared'
import { createElement } from 'react'
import type { ReactNode } from 'react'

import { accountOverview } from '../plugin/account-overview.js'
import type { AccountOverview } from '../plugin/account-overview.js'
import { accessOf, allows, billingUrl, catalogOf, slugsOf } from '../plugin/ports.js'
import { ReleaseButton } from './release-button.js'

/** @description What the overview reads from Payload's document view props. */
export interface AccountBillingViewProps {
	readonly payload: Payload
	readonly id?: number | string | undefined
	readonly doc?: Readonly<Record<string, unknown>> | undefined
	readonly initPageResult?: { readonly req: PayloadRequest } | undefined
}

const h = createElement

const when = (iso: string) => iso.slice(0, 16).replace('T', ' ')

type Path = `/${string}`

/** @description The admin's and billing's addresses, under the Next.js base path if there is one. */
const routesOf = (payload: Payload) => ({
	// Next.js does not add its base path to plain anchors, so these ask for it.
	admin: (path: Path) =>
		formatAdminURL({ adminRoute: payload.config.routes.admin, includeBasePath: true, path }),
	billing: (path: Path) => billingUrl(payload, path),
})

/** @description A titled section of the overview. */
function section(title: string, ...children: ReactNode[]) {
	return h('section', { style: { marginBottom: '2rem' } }, h('h3', null, title), ...children)
}

/** @description A table with a header row. */
function table(headers: readonly string[], rows: readonly (readonly ReactNode[])[], empty: string) {
	if (rows.length === 0) {
		return h('p', null, empty)
	}
	return h(
		'table',
		{ className: 'table', style: { width: '100%' } },
		h(
			'thead',
			null,
			h('tr', null, ...headers.map((header) => h('th', { key: header, align: 'left' }, header))),
		),
		h(
			'tbody',
			null,
			...rows.map((row, index) =>
				h('tr', { key: index }, ...row.map((cell, column) => h('td', { key: column }, cell))),
			),
		),
	)
}

/** @description The overview's sections, linking into the admin and the billing API. */
function overviewOf(
	overview: AccountOverview,
	routes: ReturnType<typeof routesOf>,
	slugs: ReturnType<typeof slugsOf>,
) {
	const { account } = overview
	const list = (slug: string, field: string, value: string) =>
		routes.admin(`/collections/${slug}?where[${field}][equals]=${encodeURIComponent(value)}`)
	const link = (href: string, text: string) => h('a', { href }, text)
	const subscription = overview.subscription
	return h(
		'div',
		{ className: 'gutter--left gutter--right', style: { paddingTop: '1.5rem' } },
		section(
			'Plan',
			h(
				'p',
				null,
				`${overview.plan} (${overview.status}), period ends ${when(overview.periodEnd)}`,
			),
			subscription === null
				? h('p', null, 'No subscription.')
				: h(
						'p',
						null,
						`${subscription.provider} subscription to ${subscription.plan}: ${subscription.status}`,
						subscription.periodEnd === null ? '' : `, paid through ${when(subscription.periodEnd)}`,
						' · ',
						link(list(slugs.subscriptions, 'account', account.id), 'Subscriptions'),
					),
		),
		section(
			'Balances',
			table(
				['Type', 'Credits', 'Next expiry'],
				overview.balances.map((entry) => [
					entry.type,
					String(entry.credits),
					entry.nextExpiry === null
						? '—'
						: `${String(entry.nextExpiry.credits)} on ${when(entry.nextExpiry.at)}`,
				]),
				'No credits.',
			),
			h(
				'p',
				null,
				`Spendable ${String(overview.purchased)} · held ${String(overview.heldCredits)} · debt ${String(overview.debt)}`,
			),
			h(
				'p',
				null,
				link(routes.admin(`/collections/${slugs.ledger}/create`), 'Record an adjustment'),
			),
		),
		section(
			'Held reservations',
			table(
				['Reservation', 'Operation', 'Units', 'Credits', 'Expires', ''],
				overview.reservations.map((reservation) => [
					reservation.id,
					reservation.operation,
					`${String(reservation.quantity)}${reservation.meter === undefined ? '' : ` ${reservation.meter}`}`,
					String(reservation.credits),
					when(reservation.expiresAt),
					h(ReleaseButton, {
						url: routes.billing(`/reservations/${encodeURIComponent(reservation.id)}/release`),
					}),
				]),
				'Nothing held.',
			),
		),
		section(
			'Recent ledger',
			table(
				['When', 'Kind', 'What', 'Credits'],
				overview.ledger.map((entry) => [
					when(entry.createdAt),
					entry.counted ? entry.kind : `${entry.kind} (backfill)`,
					entry.label ?? entry.meter ?? entry.reason ?? entry.note ?? '',
					String(entry.periodCredits + entry.purchasedCredits || entry.credits),
				]),
				'No ledger rows.',
			),
			h('p', null, link(list(slugs.ledger, 'account', account.id), 'Full ledger')),
		),
		section(
			'Payments',
			table(
				['When', 'Pack', 'Amount', 'Status', 'Review', 'Refunded', '', ''],
				overview.payments.map((payment) => [
					when(payment.createdAt),
					payment.label,
					`${String(payment.amount)} ${payment.currency.toUpperCase()}`,
					payment.dispute === 'none'
						? payment.status
						: `${payment.status}, dispute ${payment.dispute}`,
					payment.review === 'none' ? '—' : payment.review,
					String(payment.refunded),
					payment.review === 'flagged' || payment.review === 'held'
						? h(ReleaseButton, {
								url: routes.billing(
									`/payments/${encodeURIComponent(payment.reference)}/release-review`,
								),
							})
						: '',
					link(list(slugs.payments, 'reference', payment.reference), 'Open'),
				]),
				'No payments.',
			),
			h('p', null, link(list(slugs.payments, 'account', account.id), 'All payments')),
		),
	)
}

/** @description The account billing tab: the overview for staff, a refusal for anyone else. */
export async function AccountBillingView(props: AccountBillingViewProps) {
	const { payload } = props
	const req = props.initPageResult?.req
	if (req === undefined || !(await allows(accessOf(payload).read, req))) {
		return h(
			'p',
			{ className: 'gutter--left gutter--right' },
			'You cannot view billing for this account.',
		)
	}
	const id = props.id ?? props.doc?.['id']
	const overview =
		typeof id === 'string' || typeof id === 'number'
			? await accountOverview(payload, catalogOf(payload), String(id))
			: undefined
	if (overview === undefined) {
		return h('p', { className: 'gutter--left gutter--right' }, 'This account has no billing yet.')
	}
	return overviewOf(overview, routesOf(payload), slugsOf(payload))
}
