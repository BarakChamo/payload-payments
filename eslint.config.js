// @ts-check
import tseslint from 'typescript-eslint'

export default tseslint.config(
	{
		ignores: [
			'dist/**',
			'node_modules/**',
			'.tmp/**',
			'coverage/**',
			'dev/.next/**',
			'dev/app/(payload)/**',
			'dev/next-env.d.ts',
			'dev/payload-types.ts',
			'test-results/**',
			'playwright-report/**',
		],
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
		// Payment gateways are written with no Payload or provider SDK code, so a gateway package
		// depends only on the gateway contract and the billing model (docs/gateways.md).
		files: ['src/gateway/**'],
		rules: {
			'no-restricted-imports': [
				'error',
				{
					patterns: [
						{
							group: ['payload', 'payload/*', '@payloadcms/*', 'stripe'],
							message: 'Gateways are Payload-free.',
						},
						{
							group: ['../plugin/*', '../stripe/*', '../../plugin/*', '../../stripe/*'],
							message: 'Gateways depend only on the gateway contract and the billing model.',
						},
					],
				},
			],
		},
	},
	{
		files: ['scripts/**', '**/*.test.ts'],
		rules: { 'no-console': 'off' },
	},
)
