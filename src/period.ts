/**
 * @description The window a plan's grants cover: monthly on a subscription's UTC anniversary, otherwise
 * the UTC calendar month.
 */

/** @description An allowance window; `key` identifies it on ledger rows. */
export interface Period {
	readonly start: Date
	readonly end: Date
	readonly key: string
}

function anniversary(anchor: Date, months: number): Date {
	const date = new Date(anchor)
	date.setUTCDate(1)
	date.setUTCMonth(date.getUTCMonth() + months + 1, 0)
	date.setUTCDate(Math.min(anchor.getUTCDate(), date.getUTCDate()))
	return date
}

/** @description The current period for an account, from its subscription period when it has one. */
export function currentPeriod(
	now: Date,
	subscription?: { readonly start: Date; readonly end: Date; readonly annual?: boolean },
): Period {
	if (subscription !== undefined && subscription.start <= now && now < subscription.end) {
		if (subscription.annual !== true) {
			return {
				start: subscription.start,
				end: subscription.end,
				key: subscription.start.toISOString(),
			}
		}
		const anchor = subscription.start
		let months =
			(now.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
			now.getUTCMonth() -
			anchor.getUTCMonth()
		if (anniversary(anchor, months) > now) {
			months -= 1
		}
		const start = anniversary(anchor, months)
		const end = new Date(
			Math.min(anniversary(anchor, months + 1).getTime(), subscription.end.getTime()),
		)
		return { start, end, key: start.toISOString() }
	}
	const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
	const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
	return { end, key: start.toISOString(), start }
}
