/** @description A provider's latest account read wins if account selection or focus starts another. */
export function snapshotReader<T>(load: () => Promise<T>, publish: (value: T | undefined) => void) {
	let generation = 0
	return async () => {
		generation += 1
		const ticket = generation
		publish(undefined)
		const value = await load()
		if (generation === ticket) {
			publish(value)
		}
	}
}
