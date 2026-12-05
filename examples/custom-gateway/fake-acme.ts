/**
 * @description Test support for the Acme Pay example: Acme's API over an in-memory store of
 * checkouts, standing in for the recorded answers a real adapter's suite would replay, and notices
 * signed as Acme signs them.
 */

import type { Notice } from 'payload-payments/gateway'
import { hmac } from 'payload-payments/gateway'
import { z } from 'zod'

import { ACME_SIGNATURE } from './src/acme-pay.js'

/** @description Acme's API over an in-memory store, with controls for what Acme does next. */
export function fakeAcme() {
	const checkouts = new Map<
		string,
		{ id: string; amount: number; currency: string; state: string }
	>()
	const respond: typeof fetch = async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input)
		if (init?.method === 'POST' && url.pathname === '/checkouts') {
			const body = z
				.object({ reference: z.string(), amount: z.number(), currency: z.string() })
				.parse(JSON.parse(z.string().parse(init.body)))
			const id = `acme_${body.reference}`
			checkouts.set(body.reference, {
				id,
				amount: body.amount,
				currency: body.currency,
				state: 'OPEN',
			})
			return Response.json({ code: '00', data: { id, url: `https://pay.acme.example/${id}` } })
		}
		const reference = url.pathname.split('/').at(-1) ?? ''
		const checkout = checkouts.get(reference)
		return checkout === undefined
			? Response.json({ code: '02' })
			: Response.json({
					code: '00',
					data: {
						reference,
						state: checkout.state,
						amount: checkout.amount,
						currency: checkout.currency,
						transaction: checkout.state === 'PAID' ? `tx_${reference}` : null,
					},
				})
	}
	const set = (state: string) => (reference: string) => {
		const checkout = checkouts.get(reference)
		if (checkout !== undefined) {
			checkout.state = state
		}
	}
	return { respond, open: set('OPEN'), paid: set('PAID'), failed: set('FAILED') }
}

/** @description A notice as Acme would post it, signed with `key`. */
export function acmeNotice(event: string, reference: string, key: string): Notice {
	const body = JSON.stringify({ event, data: { reference } })
	return { headers: new Headers({ [ACME_SIGNATURE]: hmac('sha512', key, body) }), body }
}
