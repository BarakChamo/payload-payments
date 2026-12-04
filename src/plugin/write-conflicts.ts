/**
 * @description Recognizes a write that lost a race to a concurrent transaction before the winner
 * committed. MongoDB reports that as a `TransientTransactionError` (a write conflict), not as a
 * duplicate key, and expects the caller to retry; Payload 3's MongoDB adapter passes it through.
 * Callers treat it like a taken key or sequence: re-read and try again within their bound.
 */

/** @description How deep an error's `cause` chain is searched; adapters wrap at most a few times. */
const CAUSE_DEPTH = 4

const TRANSIENT_LABEL = 'TransientTransactionError'
/** @description MongoDB's `WriteConflict` server error code. */
const WRITE_CONFLICT = 112

interface MongoLikeError {
	readonly code?: unknown
	readonly errorLabels?: unknown
	readonly errorLabelSet?: unknown
	readonly errorResponse?: { readonly errorLabels?: unknown }
	readonly cause?: unknown
}

function hasTransientLabel(error: MongoLikeError): boolean {
	const lists = [error.errorLabels, error.errorResponse?.errorLabels]
	if (lists.some((labels) => Array.isArray(labels) && labels.includes(TRANSIENT_LABEL))) {
		return true
	}
	return error.errorLabelSet instanceof Set && error.errorLabelSet.has(TRANSIENT_LABEL)
}

/** @description Whether `error`, or an error it wraps, is a transient write conflict. */
export function isTransientConflict(error: unknown): boolean {
	let current: unknown = error
	for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
		if (typeof current !== 'object' || current === null) {
			return false
		}
		const candidate = current as MongoLikeError
		if (candidate.code === WRITE_CONFLICT || hasTransientLabel(candidate)) {
			return true
		}
		current = candidate.cause
	}
	return false
}

/**
 * @description Runs idempotent `work`, running it again when it loses a race to a concurrent
 * transaction, at most `attempts` times in all. Any other failure, or the last conflict once the
 * bound is reached, is rethrown. Only for work that is safe to repeat, such as a provider notice.
 */
export async function retryTransient<T>(work: () => Promise<T>, attempts: number): Promise<T> {
	for (let attempt = 1; attempt < attempts; attempt += 1) {
		try {
			return await work()
		} catch (error) {
			if (!isTransientConflict(error)) {
				throw error
			}
		}
	}
	return work()
}
