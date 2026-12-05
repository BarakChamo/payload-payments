/**
 * @description The payment gateway contract: what a provider that takes money for credit packs
 * implements, with no Payload code. Billing (the plugin) starts a hosted checkout for a pending
 * payment, reads the provider's signed notices, and decides every payment by asking the provider
 * what happened (a lookup) rather than trusting the notice. A provider package implements this and
 * nothing else; `defineGateway` adds the checks every provider shares.
 */

import type { Result } from '@tenets/result'

/** @description A hosted checkout billing asks a gateway to open for one pending payment. */
export interface CheckoutRequest {
	/** @description Billing's payment reference: 32 hex characters. */
	readonly reference: string
	/** @description In the currency's minor units. */
	readonly amount: number
	/** @description Lower-case ISO code; a gateway changes case at its own edge. */
	readonly currency: string
	/** @description What the buyer sees, such as the pack's label. */
	readonly description: string
	readonly customer: {
		/** @description The billing account paying. */
		readonly id: string
		readonly name: string
		/** @description The account's customer at this provider, when billing has one. */
		readonly reference?: string | undefined
	}
	/** @description Where the provider sends the buyer afterwards. */
	readonly returnUrl: string
	/** @description Where the provider posts its notices, for providers that take it per checkout. */
	readonly noticeUrl: string
	/** @description When the checkout must close, within the gateway's `expiry`; absent without one. */
	readonly expiresAt?: Date | undefined
}

/** @description A checkout the provider opened. */
export interface StartedCheckout {
	/** @description The provider's hosted page; always `https:`. */
	readonly redirectUrl: string
	/** @description The provider's id for the checkout, which lookups may need. */
	readonly checkoutRef: string
	/** @description A customer the provider created for the account, for billing to keep. */
	readonly customerRef?: string | undefined
}

/** @description What identifies a payment to its provider. */
export interface PaymentKeys {
	readonly reference: string
	readonly checkoutRef?: string | undefined
}

/** @description Non-secret details for support, such as the provider's status words. */
export type OutcomeSummary = Readonly<Record<string, string | number | boolean | null>>

/** @description What the provider says happened to a payment. */
export type PaymentOutcome =
	| {
			readonly status: 'open' | 'pending' | 'failed'
			readonly reference: string
			readonly summary: OutcomeSummary
	  }
	| {
			readonly status: 'paid'
			readonly reference: string
			/** @description What was charged, in the currency's minor units. */
			readonly amount: number
			/** @description Any case; billing compares it in lower case. */
			readonly currency: string
			/** @description The provider's id for the money, which refunds use. */
			readonly providerRef: string
			readonly paidAt?: Date | undefined
			readonly summary: OutcomeSummary
	  }

/** @description What a verified notice is about. Payments are decided by a lookup, not the notice. */
export type NoticeHint =
	| {
			readonly kind: 'payment'
			readonly reference?: string | undefined
			readonly checkoutRef?: string | undefined
	  }
	| {
			readonly kind: 'refund'
			/** @description The payment's `providerRef`. */
			readonly providerRef: string
			readonly refundRef: string
			readonly amount: number
			readonly succeeded: boolean
	  }
	| {
			readonly kind: 'dispute'
			readonly providerRef: string
			readonly disputeRef: string
			/** @description Null while a closed dispute is undecided. */
			readonly state: 'opened' | 'won' | 'lost' | null
	  }
	| {
			readonly kind: 'fraudWarning'
			/** @description The payment's `providerRef`. */
			readonly providerRef: string
			/** @description The provider's id for the warning; replays of it apply once. */
			readonly warningRef: string
	  }
	| { readonly kind: 'unrelated' }

/** @description A notice as it arrived. */
export interface Notice {
	readonly headers: Headers
	readonly body: string
}

/** @description A refund billing asks the provider to make. */
export interface RefundRequest {
	readonly reference: string
	readonly providerRef: string
	/** @description In the payment's currency's minor units. */
	readonly amount: number
	/**
	 * @description What billing had already refunded of the payment before this request, in the same
	 * units. A provider that charged more than billing quoted, such as tax added on top, converts
	 * from it so partial refunds add up to the whole charge.
	 */
	readonly refunded: number
	readonly currency: string
	/** @description Stable per refund request, for the provider's idempotency. */
	readonly idempotencyKey: string
}

/** @description Why a gateway call did nothing; the message is safe to show. */
export interface GatewayError {
	readonly code:
		| 'INVALID_REQUEST'
		| 'UNSUPPORTED_CURRENCY'
		| 'BELOW_MINIMUM'
		| 'PROVIDER_UNAVAILABLE'
		| 'PROVIDER_REJECTED'
		| 'NOT_FOUND'
		| 'INVALID_RESPONSE'
	readonly provider: string
	readonly message: string
	/** @description The provider's own code, for `PROVIDER_REJECTED`. */
	readonly providerCode?: string | undefined
}

/** @description Why a notice was refused. */
export interface NoticeError {
	readonly code: 'BAD_SIGNATURE' | 'MALFORMED'
	readonly message: string
}

/** @description A payment provider for credit packs. */
export interface PaymentGateway {
	/** @description Lower snake case, unique among a host's providers; recorded on each payment. */
	readonly provider: string
	/** @description Lower-case ISO codes it charges in; empty accepts any. */
	readonly currencies: readonly string[]
	/** @description The smallest amount it charges, per currency, in minor units. */
	readonly minimums?: Readonly<Record<string, number>> | undefined
	/** @description How far ahead a checkout may close; absent when its checkouts never expire. */
	readonly expiry?: { readonly minMinutes: number; readonly maxMinutes: number } | undefined
	readonly startCheckout: (
		request: CheckoutRequest,
	) => Promise<Result<StartedCheckout, GatewayError>>
	readonly lookup: (keys: PaymentKeys) => Promise<Result<PaymentOutcome, GatewayError>>
	readonly readNotice: (notice: Notice) => Promise<Result<NoticeHint, NoticeError>>
	/** @description The answer the provider expects for a notice it delivered. */
	readonly acknowledgement: () => Response
	/** @description Asks for a refund; the reversal lands with the provider's refund notice. */
	readonly refund?: ((request: RefundRequest) => Promise<Result<void, GatewayError>>) | undefined
}

/** @description Whether a gateway charges in a currency. */
export function sells(gateway: Pick<PaymentGateway, 'currencies'>, currency: string): boolean {
	return gateway.currencies.length === 0 || gateway.currencies.includes(currency)
}
