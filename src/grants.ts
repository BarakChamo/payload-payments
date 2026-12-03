/**
 * @description Credits earned for a monthly grant window across confirmed paid plan changes, each
 * change earning its share of the window. A catalog with whole credits rounds the total down, so
 * proration never grants a fraction or more than the plans promised.
 */
export function windowGrant(
	start: Date,
	end: Date,
	changes: readonly { start: Date; credits: number }[],
	options: { readonly integerCredits?: boolean | undefined } = {},
): number {
	const ordered = changes.toSorted((left, right) => left.start.getTime() - right.start.getTime())
	const duration = end.getTime() - start.getTime()
	let grant = 0
	for (const [index, change] of ordered.entries()) {
		const from = Math.max(start.getTime(), change.start.getTime())
		const to = Math.min(end.getTime(), ordered[index + 1]?.start.getTime() ?? end.getTime())
		grant += (change.credits * Math.max(0, to - from)) / duration
	}
	const settled = Math.round(grant * 1e6) / 1e6
	return options.integerCredits === true ? Math.floor(settled) : settled
}
