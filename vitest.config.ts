import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { defineConfig } from 'vitest/config'

const dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
	resolve: { tsconfigPaths: true },
	root: dirname,
	test: {
		coverage: {
			include: ['src/**/*.ts'],
			exclude: ['src/**/*.test.ts', 'src/**/*-test-support.ts', 'src/**/*-harness.ts'],
			reporter: ['text', 'html'],
		},
		projects: [
			{
				extends: true,
				test: {
					name: 'unit',
					environment: 'node',
					include: ['src/**/*.unit.test.ts', 'examples/**/*.unit.test.ts'],
				},
			},
			{
				extends: true,
				test: {
					name: 'int',
					environment: 'node',
					include: ['src/**/*.integration.test.ts', 'examples/**/*.integration.test.ts'],
					hookTimeout: 180_000,
					testTimeout: 60_000,
					fileParallelism: false,
				},
			},
			{
				extends: true,
				test: {
					name: 'live',
					environment: 'node',
					include: ['src/**/*.live.test.ts', 'examples/**/*.live.test.ts'],
					hookTimeout: 300_000,
					testTimeout: 300_000,
					fileParallelism: false,
				},
			},
		],
	},
})
