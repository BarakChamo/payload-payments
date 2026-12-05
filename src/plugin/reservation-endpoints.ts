/**
 * @description The reservation routes: reading one (`GET /reservations/:id`, for members of its
 * account and the service account), ending one (`POST /reservations/:id/capture|release|fail`) and
 * extending one (`POST /reservations/:id/extend`), both for the service account only (staff who
 * adjust credits may also release one), plus the
 * original `POST /release`. Each answers the reservation as `reservationSchema` reads it.
 */

import type { Endpoint, PayloadRequest } from 'payload'
import { z } from 'zod'

import { captureRequestSchema, extendRequestSchema } from '../http-commands.js'
import { membershipIn } from './accounts.js'
import { bodyOf, fail, privilegedRefusal, signedIn } from './endpoint-support.js'
import type { BillingEndpointInput } from './endpoint-support.js'
import { allows } from './ports.js'
import type { BillingRule } from './ports.js'
import { endReservation, extendReservation, reservationOf } from './reservations.js'
import type { Ending, Reservation, ReservationError } from './reservations.js'

const ERROR_STATUSES = {
	UNKNOWN_RESERVATION: 404,
	RESERVATION_ENDED: 409,
	INVALID_RESERVATION: 400,
	BILLING_BUSY: 503,
} as const

/** @description A reservation on the wire; `released` is true once it ended keeping nothing. */
function wire(reservation: Reservation) {
	return {
		...reservation,
		expiresAt: reservation.expiresAt.toISOString(),
		released: reservation.status !== 'held' && reservation.capturedQuantity === 0,
	}
}

/** @description The response for a reservation call's result. */
function answer(result: { ok: true; value: Reservation } | { ok: false; error: ReservationError }) {
	return result.ok
		? Response.json(wire(result.value))
		: Response.json({ error: result.error }, { status: ERROR_STATUSES[result.error.code] })
}

const idOf = (request: PayloadRequest) => String(request.routeParams?.['id'])

/** @description A service-only route that parses its body with `schema` and calls `run`. */
function serviceRoute<T>(
	input: BillingEndpointInput,
	action: string,
	schema: z.ZodType<T>,
	run: (request: PayloadRequest, body: T) => Promise<Response>,
	rule: BillingRule = input.access.usage,
): Endpoint {
	return {
		method: 'post',
		path: `/reservations/:id/${action}`,
		handler: async (request) => {
			const refused = await privilegedRefusal(
				input,
				request,
				rule,
				'Only the service account ends or extends a reservation.',
			)
			if (refused !== undefined) {
				return refused
			}
			const body = schema.safeParse((await bodyOf(request)) ?? {})
			return body.success
				? run(request, body.data)
				: fail(400, 'INVALID_REQUEST', `That is not a valid ${action} request.`)
		},
	}
}

/** @description The route that ends a reservation the way `ending` reads its body. */
function endingRoute<T>(
	input: BillingEndpointInput,
	action: string,
	schema: z.ZodType<T>,
	ending: (body: T) => Ending,
	rule: BillingRule = input.access.usage,
): Endpoint {
	return serviceRoute(
		input,
		action,
		schema,
		async (request, body) =>
			answer(
				await endReservation(request.payload, input.catalog, {
					reservation: idOf(request),
					ending: ending(body),
				}),
			),
		rule,
	)
}

/** @description The reservation routes, with paths relative to the base path. */
export function reservationEndpoints(input: BillingEndpointInput): Endpoint[] {
	const { catalog } = input
	const empty = z.object({})
	return [
		{
			method: 'get',
			path: '/reservations/:id',
			handler: async (request) => {
				const user = signedIn(request)
				if (user === undefined) {
					return fail(401, 'UNAUTHENTICATED', 'Sign in to view a reservation.')
				}
				// Reading it fails a lapsed reservation under its policy.
				const current = await reservationOf(request.payload, catalog, idOf(request))
				const visible =
					current !== undefined &&
					((await allows(input.access.usage, request)) ||
						(await membershipIn(request.payload, user.id, current.account)) !== undefined)
				return visible
					? Response.json(wire(current))
					: fail(404, 'NOT_FOUND', 'Reservation missing.')
			},
		},
		endingRoute(input, 'capture', captureRequestSchema, (body) => ({
			kind: 'capture',
			quantity: body.quantity,
		})),
		// Releasing refunds the payer in full, so staff who adjust credits may do it too.
		endingRoute(
			input,
			'release',
			empty,
			() => ({ kind: 'release' }),
			async (request) =>
				(await allows(input.access.usage, request)) || (await allows(input.access.adjust, request)),
		),
		endingRoute(input, 'fail', empty, () => ({ kind: 'fail' })),
		serviceRoute(input, 'extend', extendRequestSchema, async (request, body) =>
			answer(
				await extendReservation(request.payload, catalog, {
					reservation: idOf(request),
					ttlMinutes: body.ttlMinutes,
				}),
			),
		),
		{
			method: 'post',
			path: '/release',
			handler: async (request) => {
				const refused = await privilegedRefusal(
					input,
					request,
					input.access.usage,
					'Service key required.',
				)
				if (refused !== undefined) {
					return refused
				}
				const body = z
					.object({ reservation: z.string().startsWith('hold:') })
					.safeParse(await bodyOf(request))
				if (!body.success) {
					return fail(400, 'INVALID_REQUEST', 'Reservation required.')
				}
				const released = await endReservation(request.payload, catalog, {
					reservation: body.data.reservation,
					ending: { kind: 'release' },
				})
				if (!released.ok && released.error.code === 'UNKNOWN_RESERVATION') {
					return fail(404, 'UNKNOWN_RESERVATION', 'Reservation missing.')
				}
				if (!released.ok && released.error.code === 'BILLING_BUSY') {
					return fail(503, 'BILLING_BUSY', released.error.message)
				}
				return Response.json({ released: released.ok })
			},
		},
	]
}
