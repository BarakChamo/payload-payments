/** @description Signature helpers for gateway notices: keyed hashes and constant-time comparison. */

import { createHmac, timingSafeEqual } from 'node:crypto'

/** @description A keyed hash of `data`, as most providers sign their notices. */
export function hmac(
	algorithm: 'sha1' | 'sha256' | 'sha512',
	key: string,
	data: string,
	encoding: 'hex' | 'base64' = 'hex',
): string {
	return createHmac(algorithm, key).update(data).digest(encoding)
}

/** @description Whether two signatures match, in time that does not depend on where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
	const left = Buffer.from(a)
	const right = Buffer.from(b)
	return left.length === right.length && timingSafeEqual(left, right)
}
