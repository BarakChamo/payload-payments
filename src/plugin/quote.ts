/**
 * @description Plan quotes: an authenticated, account-bound preview of a plan change, valid for ten
 * minutes. The token carries what the provider priced the change against, so confirmation applies
 * exactly the change that was shown. Tokens are signed with a key derived from the Payload secret.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { z } from 'zod'

const QUOTE_SECONDS = 600

const bindingValue = z.union([z.string(), z.number(), z.null()])
const sealed = z.object({
	account: z.string(),
	provider: z.string(),
	subscription: z.string(),
	plan: z.string(),
	kind: z.enum(['upgrade', 'downgrade', 'cancel', 'switch']),
	timing: z.enum(['immediate', 'renewal']),
	time: z.int(),
	amount: z.int(),
	binding: z.record(z.string(), bindingValue),
})

/** @description What a plan quote binds. */
export type SealedQuote = z.infer<typeof sealed>

/** @description A plan change cannot happen now; the message is safe to show. */
export class ChangeUnavailableError extends Error {
	public override name = 'ChangeUnavailableError'
}

/** @description The key plan quotes are signed with, derived from the Payload secret. */
export function quoteSecret(payloadSecret: string): string {
	return createHmac('sha256', payloadSecret).update('billing-plan-quotes').digest('base64url')
}

export function sign(data: string, secret: string) {
	return createHmac('sha256', secret).update(data).digest('base64url')
}

export function seal(value: SealedQuote, secret: string) {
	const data = Buffer.from(JSON.stringify(value)).toString('base64url')
	return `${data}.${sign(data, secret)}`
}

/** @description When a quote sealed at `time` (epoch seconds) stops being accepted. */
export const quoteExpiry = (time: number) => new Date((time + QUOTE_SECONDS) * 1000)

/**
 * @description The quote a token seals.
 *
 * @throws { ChangeUnavailableError } When the token is forged, malformed or expired.
 */
export function unseal(token: string, secret: string): SealedQuote {
	const [data = '', signature = '', trailing] = token.split('.')
	if (trailing !== undefined) {
		throw new ChangeUnavailableError('Refresh your plan preview.')
	}
	const known = Buffer.from(sign(data, secret))
	const supplied = Buffer.from(signature)
	if (known.length !== supplied.length || !timingSafeEqual(known, supplied)) {
		throw new ChangeUnavailableError('Refresh your plan preview.')
	}
	const value = sealed.safeParse(JSON.parse(Buffer.from(data, 'base64url').toString()))
	if (!value.success) {
		throw new ChangeUnavailableError('Refresh your plan preview.')
	}
	if (Date.now() >= quoteExpiry(value.data.time).getTime()) {
		throw new ChangeUnavailableError('This preview expired. Request a new one.')
	}
	return value.data
}
