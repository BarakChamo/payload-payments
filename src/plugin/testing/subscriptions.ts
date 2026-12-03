/**
 * @description A deterministic subscription provider for testing billing without a real one. Its
 * checkout URL names what was asked; it takes signed `subscribed`, `renewed` and `canceled`
 * notices on billing's notice route, as a provider would report them, and records them through
 * billing's operations. Notices are signed like the test gateway's, with the same default key. Plan
 * changes price an upgrade at the monthly price difference and apply at once or at renewal; usage
 * reports are kept for assertions. Every event is idempotent.
 */

import { err, ok } from '@tenets/result'
import type { Result } from '@tenets/result'
import type { Payload } from 'payload'
import { z } from 'zod'

import { constantTimeEqual, hmac } from '../../gateway/index.js'
import type { Notice, NoticeError } from '../../gateway/index.js'
import { TEST_SIGNATURE_HEADER } from '../../gateway/testing/index.js'
import type { BillingCatalog } from '../../index.js'
import { recordPaidPeriod } from '../paid-periods.js'
import { ChangeUnavailableError } from '../quote.js'
import type { SubscriptionProvider } from '../subscription-provider.js'
import { recordSubscription, subscriptionByReference } from '../subscription-records.js'
import type { SubscriptionRecord } from '../subscription-records.js'

/** @description The provider's name, as subscriptions record it. */
export const TEST_SUBSCRIPTIONS = 'test_subscriptions'

const DAY = 86_400_000

const at = z.coerce.date().optional()
const testEvent = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('subscribed'),
		account: z.string(),
		reference: z.string(),
		plan: z.string(),
		annual: z.boolean().default(false),
		trialDays: z.number().default(0),
		at,
	}),
	z.object({ type: z.literal('renewed'), reference: z.string() }),
	z.object({ type: z.literal('canceled'), reference: z.string() }),
])

/** @description A usage report the provider received. */
export interface TestUsage {
	readonly account: string
	readonly meter: string
	readonly quantity: number
	readonly key: string
}

/** @description The test provider, with the usage it was asked to bill. */
export interface TestSubscriptions extends SubscriptionProvider {
	readonly usage: TestUsage[]
}

/** @description A month or a year after `start`, as providers bill calendar periods. */
function periodEnd(start: Date, annual: boolean): Date {
	const end = new Date(start)
	if (annual) {
		end.setUTCFullYear(end.getUTCFullYear() + 1)
	} else {
		end.setUTCMonth(end.getUTCMonth() + 1)
	}
	return end
}

export function testSubscriptions(
	catalog: BillingCatalog,
	secret = 'test-gateway-secret',
): TestSubscriptions {
	const usage: TestUsage[] = []
	const monthly = (plan: string) => catalog.plans[plan]?.price?.monthly ?? 0

	async function paid(payload: Payload, record: SubscriptionRecord, proration: boolean) {
		if (record.periodStart === undefined || record.periodEnd === undefined) {
			return
		}
		await recordPaidPeriod(payload, catalog, {
			key: `${record.reference}:${record.plan}:${record.periodStart.toISOString()}`,
			account: record.account,
			subscription: record.reference,
			plan: record.plan,
			start: record.periodStart,
			end: record.periodEnd,
			annual: record.annual,
			proration,
		})
	}

	async function known(payload: Payload, reference: string): Promise<SubscriptionRecord> {
		const record = await subscriptionByReference(payload, TEST_SUBSCRIPTIONS, reference)
		if (record === undefined) {
			throw new ChangeUnavailableError('Unknown test subscription.')
		}
		return record
	}

	async function apply(payload: Payload, event: z.infer<typeof testEvent>) {
		if (event.type === 'subscribed') {
			const start = event.at ?? new Date()
			const trialing = event.trialDays > 0
			const record: SubscriptionRecord = {
				account: event.account,
				provider: TEST_SUBSCRIPTIONS,
				reference: event.reference,
				plan: event.plan,
				status: trialing ? 'trialing' : 'active',
				annual: event.annual,
				periodStart: start,
				periodEnd: trialing
					? new Date(start.getTime() + event.trialDays * DAY)
					: periodEnd(start, event.annual),
				trialEnd: trialing ? new Date(start.getTime() + event.trialDays * DAY) : undefined,
				cancelAt: undefined,
				scheduledChange: undefined,
			}
			await recordSubscription(payload, record)
			if (!trialing) {
				await paid(payload, record, false)
			}
			return
		}
		const record = await known(payload, event.reference)
		if (event.type === 'canceled') {
			await recordSubscription(payload, { ...record, status: 'canceled' })
			return
		}
		const start = record.periodEnd ?? new Date()
		const renewed: SubscriptionRecord = {
			...record,
			status: 'active',
			plan: record.scheduledChange?.plan ?? record.plan,
			periodStart: start,
			periodEnd: periodEnd(start, record.annual),
			scheduledChange: undefined,
		}
		await recordSubscription(payload, renewed)
		await paid(payload, renewed, false)
	}

	async function receive(payload: Payload, notice: Notice): Promise<Result<void, NoticeError>> {
		const signature = notice.headers.get(TEST_SIGNATURE_HEADER) ?? ''
		if (!constantTimeEqual(signature, hmac('sha256', secret, notice.body))) {
			return err({ code: 'BAD_SIGNATURE', message: 'The notice signature is invalid.' })
		}
		const event = testEvent.safeParse(JSON.parse(notice.body))
		if (event.success) {
			await apply(payload, event.data)
		}
		return ok(undefined)
	}

	return {
		name: TEST_SUBSCRIPTIONS,
		usage,
		startCheckout: async ({ account, plan, annual, trialDays, returnUrl }) => {
			const url = new URL('https://subscriptions.example/checkout')
			url.search = new URLSearchParams({
				account: account.id,
				plan,
				annual: String(annual),
				trialDays: String(trialDays),
				returnUrl,
			}).toString()
			return ok({ url: url.toString() })
		},
		openPortal: async ({ account }) =>
			ok({ url: `https://subscriptions.example/portal/${account.id}` }),
		changes: {
			price: async ({ subscription, change }) => ({
				currency: catalog.currency,
				amountDue:
					change.timing === 'immediate'
						? Math.max(0, monthly(change.plan) - monthly(subscription.plan))
						: 0,
				period: {
					start: subscription.periodStart ?? new Date(),
					end: subscription.periodEnd ?? new Date(),
				},
				binding: { plan: subscription.plan, end: subscription.periodEnd?.getTime() ?? null },
			}),
			apply: async ({ payload, subscription, change, binding }) => {
				if (binding['plan'] !== subscription.plan) {
					throw new ChangeUnavailableError('The subscription changed. Request a new preview.')
				}
				if (change.kind === 'cancel') {
					await recordSubscription(payload, { ...subscription, cancelAt: subscription.periodEnd })
					return { status: 'scheduled', url: null }
				}
				if (change.timing === 'renewal') {
					const when = subscription.periodEnd ?? new Date()
					await recordSubscription(payload, {
						...subscription,
						scheduledChange: { plan: change.plan, at: when },
					})
					return { status: 'scheduled', url: null }
				}
				// The rest of the period is paid at the new plan's price.
				await recordSubscription(payload, { ...subscription, plan: change.plan })
				await paid(payload, { ...subscription, plan: change.plan, periodStart: new Date() }, true)
				return { status: 'applied', url: null }
			},
			undo: async ({ payload, subscription }) => {
				if (subscription.scheduledChange === undefined && subscription.cancelAt === undefined) {
					throw new ChangeUnavailableError('There is no scheduled change to undo.')
				}
				await recordSubscription(payload, {
					...subscription,
					scheduledChange: undefined,
					cancelAt: undefined,
				})
			},
		},
		reportUsage: async ({ account, meter, quantity, key }) => {
			usage.push({ account: account.id, meter, quantity, key })
		},
		receiveNotice: receive,
	}
}
