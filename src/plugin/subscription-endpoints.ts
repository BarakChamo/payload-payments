/**
 * @description The subscription endpoints: a manager subscribes an account to a paid plan through
 * the subscription provider's hosted checkout, opens its billing portal, and previews, confirms or
 * undoes a plan change. Billing checks who may act, which plans the account may take, whether a
 * subscription already exists and whether a trial is still due, before any provider call.
 */

import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'

import { changeResult, planChangeRequest, planQuote } from '../changes.js'
import { checkoutResponseSchema } from '../http.js'
import { planTransition } from '../index.js'
import { membershipIn } from './accounts.js'
import { allowedOrigin, bodyOf, fail, managedAccount, signedIn } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { planChanges } from './plan-changes.js'
import { ChangeUnavailableError } from './quote.js'
import type { SubscriptionProvider } from './subscription-provider.js'
import { hadTrial, subscriptionOf } from './subscription-records.js'

const accountId = z.union([z.string(), z.number()]).transform(String)
const returnUrl = z.string().min(1).max(2048).optional()
const subscribeRequest = z.object({
	accountId,
	plan: z.string().min(1),
	annual: z.boolean().default(false),
	returnUrl,
})
const portalRequest = z.object({ accountId, returnUrl })

/**
 * @description Where the provider sends the manager back: the requested URL or path on the calling
 * application's origin, or its billing view. Undefined for any other origin.
 */
function returnTo(origin: string, requested: string | undefined): string | undefined {
	if (requested === undefined) {
		return `${origin}/?billing=open`
	}
	if (!URL.canParse(requested, origin)) {
		return undefined
	}
	const url = new URL(requested, origin)
	return url.origin === origin ? url.toString() : undefined
}

/** @description Days of trial the account gets on this plan: none if it ever had one. */
async function trialDaysFor(
	request: PayloadRequest,
	days: number | undefined,
	account: string,
): Promise<number> {
	if (days === undefined || days <= 0) {
		return 0
	}
	return (await hadTrial(request.payload, account)) ? 0 : days
}

async function subscribe(
	input: BillingEndpointInput,
	provider: SubscriptionProvider,
	request: PayloadRequest,
) {
	const body = subscribeRequest.safeParse(await bodyOf(request))
	if (!body.success) {
		return fail(400, 'INVALID_REQUEST', 'An account and a plan are required.')
	}
	const actor = await managedAccount(input, request, body.data.accountId, 'change plans')
	if ('refusal' in actor) {
		return actor.refusal
	}
	const { catalog } = input
	const plan = Object.hasOwn(catalog.plans, body.data.plan)
		? catalog.plans[body.data.plan]
		: undefined
	const offered =
		plan?.price !== undefined &&
		(!body.data.annual || plan.price.annual !== undefined) &&
		planTransition(catalog, catalog.freePlan, body.data.plan, actor.account.type) !== null
	if (plan === undefined || !offered) {
		return fail(400, 'PLAN_UNAVAILABLE', 'That plan is not offered to this account.')
	}
	if ((await subscriptionOf(request.payload, actor.account.id)) !== undefined) {
		return fail(409, 'SUBSCRIPTION_EXISTS', 'This account already has a subscription.')
	}
	const url = returnTo(actor.origin, body.data.returnUrl)
	if (url === undefined) {
		return fail(400, 'INVALID_REQUEST', 'Return to this application.')
	}
	const started = await provider.startCheckout({
		payload: request.payload,
		account: actor.account,
		plan: body.data.plan,
		annual: body.data.annual,
		trialDays: await trialDaysFor(request, plan.trialDays, actor.account.id),
		returnUrl: url,
	})
	if (!started.ok) {
		return fail(502, started.error.code, started.error.message)
	}
	return Response.json(checkoutResponseSchema.parse(started.value))
}

async function portal(
	input: BillingEndpointInput,
	provider: SubscriptionProvider,
	request: PayloadRequest,
) {
	if (provider.openPortal === undefined) {
		return fail(409, 'BILLING_DISABLED', 'The billing portal is not available.')
	}
	const body = portalRequest.safeParse(await bodyOf(request))
	if (!body.success) {
		return fail(400, 'INVALID_REQUEST', 'An account is required.')
	}
	const actor = await managedAccount(input, request, body.data.accountId, 'manage billing')
	if ('refusal' in actor) {
		return actor.refusal
	}
	const url = returnTo(actor.origin, body.data.returnUrl)
	if (url === undefined) {
		return fail(400, 'INVALID_REQUEST', 'Return to this application.')
	}
	const opened = await provider.openPortal({
		payload: request.payload,
		account: actor.account,
		returnUrl: url,
	})
	if (!opened.ok) {
		return fail(502, opened.error.code, opened.error.message)
	}
	return Response.json(checkoutResponseSchema.parse(opened.value))
}

async function changePlan(
	input: BillingEndpointInput,
	changes: ReturnType<typeof planChanges>,
	request: PayloadRequest,
) {
	const user = signedIn(request)
	if (!user) {
		return fail(401, 'UNAUTHENTICATED', 'Sign in to manage billing.')
	}
	if (allowedOrigin(request.headers.get('origin'), input.hosts) === undefined) {
		return fail(400, 'INVALID_REQUEST', 'Manage billing from the app.')
	}
	const parsed = planChangeRequest.safeParse(await bodyOf(request))
	if (!parsed.success) {
		return fail(400, 'INVALID_REQUEST', 'Provide a valid plan change.')
	}
	const command = parsed.data
	const member = await membershipIn(request.payload, user.id, command.accountId)
	if (member?.canManage !== true) {
		return fail(403, 'FORBIDDEN', 'Only account managers can change plans.')
	}
	try {
		if (command.operation === 'preview') {
			return Response.json(
				planQuote.parse(await changes.preview(request.payload, member.account, command.plan)),
			)
		}
		const result =
			command.operation === 'confirm'
				? await changes.confirm(request.payload, member.account, command.token)
				: await changes.undo(request.payload, member.account)
		return Response.json(changeResult.parse(result))
	} catch (error) {
		if (error instanceof ChangeUnavailableError) {
			return fail(409, 'CHANGE_UNAVAILABLE', error.message)
		}
		request.payload.logger.error({ err: error, msg: 'Plan change request failed' })
		return fail(
			502,
			'BILLING_UNAVAILABLE',
			'The subscription could not be updated. Refresh billing before retrying.',
		)
	}
}

const disabled = () => fail(409, 'BILLING_DISABLED', 'Subscriptions are not configured.')

/** @description The subscription endpoints; without a provider each answers that billing is off. */
export function subscriptionEndpoints(input: BillingEndpointInput): Endpoint[] {
	const provider = input.subscriptions
	const changes =
		provider?.changes === undefined
			? undefined
			: planChanges(input.catalog, provider, provider.changes)
	return [
		{
			method: 'post',
			path: '/subscriptions/checkout',
			handler: async (request) =>
				provider === undefined ? disabled() : subscribe(input, provider, request),
		},
		{
			method: 'post',
			path: '/subscriptions/portal',
			handler: async (request) =>
				provider === undefined ? disabled() : portal(input, provider, request),
		},
		{
			method: 'post',
			path: '/plan-change',
			handler: async (request) =>
				changes === undefined ? disabled() : changePlan(input, changes, request),
		},
	]
}
