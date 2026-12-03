// @ts-check
import tseslint from 'typescript-eslint'

export default tseslint.config(
	{
		ignores: ['dist/**', 'node_modules/**', '.tmp/**', 'coverage/**', 'dev/.next/**', 'dev/app/(payload)/**', 'dev/next-env.d.ts', 'dev/payload-types.ts', 'test-results/**', 'playwright-report/**'],
	},
	...tseslint.configs.recommended,
	{
		rules: {
			'@typescript-eslint/no-unused-vars': [
				'error',
				{ argsIgnorePattern: '^_', varsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
			],
			'no-console': ['warn', { allow: ['warn', 'error'] }],
		},
	},
	{
		files: ['scripts/**', '**/*.test.ts'],
		rules: { 'no-console': 'off' },
	},
)
