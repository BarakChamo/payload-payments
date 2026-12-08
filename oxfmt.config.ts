/**
 * @description Formatting policy, matching the boilerplate's shared settings, with generated files
 * left alone.
 */

const formatConfig = {
	printWidth: 100,
	semi: false,
	tabWidth: 2,
	useTabs: true,
	singleQuote: true,
	trailingComma: 'all',
	jsdoc: {
		descriptionTag: true,
		bracketSpacing: true,
		descriptionWithDot: true,
		lineWrappingStyle: 'balance',
	},
	sortPackageJson: true,
	sortImports: true,
	ignorePatterns: [
		'.agents/**',
		'.claude/**',
		'.openhands/**',
		'.trail/**',
		// Agent instruction files trail writes and rewrites.
		'AGENTS.md',
		'GEMINI.md',
		'.github/copilot-instructions.md',
		// The lat knowledge graph; `lat check` validates it.
		'lat.md/**',
		'opencode.json',
		'.gemini/**',
		'.tmp/**',
		'dist/**',
		'CHANGELOG.md',
		// Payload's canonical output.
		'dev/payload-types.ts',
		'dev/app/(payload)/**',
		'dev/next-env.d.ts',
		// Written and re-added by `next dev`.
		'dev/AGENTS.md',
	],
}

export default formatConfig
