'use client'

/**
 * @description The admin overview's release button: staff refund a held reservation in full through
 * `POST <api><base>/reservations/:id/release`, or end a payment's review through
 * `POST <api><base>/payments/:reference/release-review`, then reload the view. Browser only.
 */

import { createElement, useState } from 'react'

/** @description Where the release goes, and what to call it. */
export interface ReleaseButtonProps {
	/** @description The reservation's or payment review's release route. */
	readonly url: string
}

/**
 * @description A button that releases one reservation or payment review and reports a refusal
 * inline.
 */
export function ReleaseButton({ url }: ReleaseButtonProps) {
	const [state, setState] = useState<'idle' | 'busy' | 'failed'>('idle')
	const release = async () => {
		setState('busy')
		const response = await fetch(url, {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json' },
			body: '{}',
		})
		if (response.ok) {
			globalThis.location.reload()
			return
		}
		setState('failed')
	}
	return createElement(
		'span',
		null,
		createElement(
			'button',
			{
				type: 'button',
				className: 'btn btn--style-secondary btn--size-small',
				disabled: state === 'busy',
				onClick: release,
			},
			state === 'busy' ? 'Releasing…' : 'Release',
		),
		state === 'failed' ? createElement('span', { role: 'alert' }, ' Release refused.') : null,
	)
}
