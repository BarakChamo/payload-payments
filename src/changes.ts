/** @description Shared commands and responses for the preview and confirmation of a plan change. */
import { z } from 'zod'

export const planChangeRequest = z.discriminatedUnion('operation', [
	z.object({ operation: z.literal('preview'), accountId: z.string(), plan: z.string() }),
	z.object({ operation: z.literal('confirm'), accountId: z.string(), token: z.string().max(8192) }),
	z.object({ operation: z.literal('undo'), accountId: z.string() }),
])
export const planQuote = z.object({
	kind: z.enum(['upgrade', 'downgrade', 'cancel', 'switch']),
	plan: z.string(),
	currency: z.string(),
	amountDue: z.number(),
	additionalCredits: z.number(),
	effectiveAt: z.iso.datetime(),
	expiresAt: z.iso.datetime(),
	token: z.string(),
})
export const changeResult = z.object({
	status: z.enum(['pending_payment', 'applied', 'scheduled', 'restored']),
	url: z.url().nullable(),
})
export type PlanQuote = z.infer<typeof planQuote>
