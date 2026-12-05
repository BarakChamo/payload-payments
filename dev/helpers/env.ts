import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LINE = /^\s*(?<name>[A-Z0-9_]+)\s*=\s*(?<value>.*)\s*$/u
const QUOTES = /^['"]|['"]$/gu

/** @description Loads the repo-root .env (without overriding existing variables). */
export const loadDevEnv = () => {
	const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env')
	if (!existsSync(file)) {
		return
	}
	for (const line of readFileSync(file, 'utf8').split(/\r?\n/u)) {
		const { name, value } = LINE.exec(line)?.groups ?? {}
		if (name !== undefined && value !== undefined && process.env[name] === undefined) {
			process.env[name] = value.replaceAll(QUOTES, '')
		}
	}
}

/** @description An environment variable, or `fallback` when it is unset or empty. */
export const envOr = (name: string, fallback: string): string => {
	const value = process.env[name]
	return value === undefined || value === '' ? fallback : value
}
