import { execFileSync } from 'node:child_process'

import { defineConfig, devices } from '@playwright/test'

/**
 * @description E2E: runs the dev app (SQLite, the dev_pay gateway) and drives the admin UI and
 * billing HTTP API.
 *
 * The app always listens on a free port, so it never fights other dev servers. When the portless
 * proxy is available (and not in CI / PORTLESS=0) that port is also published at a stable name,
 * http://payload-payments-e2e.localhost, through a static portless alias (removed in teardown). The
 * server is started directly — not through `portless run` — so Playwright can stop it cleanly.
 */
const freePort = (): number =>
	Number(
		execFileSync(process.execPath, [
			'-e',
			"const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close()})",
		]).toString(),
	)

const portless = (args: string[]): string | undefined => {
	try {
		return execFileSync('portless', args, {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 10_000,
		}).trim()
	} catch {
		return undefined
	}
}

/** @description An environment variable, with unset and empty alike read as unset. */
const env = (name: string): string | undefined => {
	const value = process.env[name]
	return value === '' ? undefined : value
}
const onCI = env('CI') !== undefined

// Playwright also loads this file in worker processes: resolve once and share through the environment.
if (env('E2E_BASE_URL') === undefined) {
	const port = Number(env('E2E_PORT')) || freePort()
	const usePortless =
		!onCI &&
		process.env['PORTLESS'] !== '0' &&
		portless(['alias', 'payload-payments-e2e', String(port), '--force']) !== undefined
	const portlessUrl = usePortless ? portless(['get', 'payload-payments-e2e']) : undefined
	process.env['E2E_PORT'] = String(port)
	process.env['E2E_PORTLESS_ALIAS'] = usePortless ? 'payload-payments-e2e' : ''
	process.env['E2E_BASE_URL'] =
		portlessUrl === undefined || portlessUrl === '' ? `http://localhost:${port}` : portlessUrl
}
const port = Number(process.env['E2E_PORT'])
const baseURL = process.env['E2E_BASE_URL']

export default defineConfig({
	forbidOnly: onCI,
	fullyParallel: false,
	globalTeardown: './test/e2e/teardown.ts',
	projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
	reporter: onCI ? 'github' : 'list',
	retries: onCI ? 1 : 0,
	testDir: './test/e2e',
	testMatch: '**/*.e2e.ts',
	timeout: 120_000,
	use: { baseURL, ignoreHTTPSErrors: true, trace: 'retain-on-failure' },
	webServer: {
		command: `rm -f dev/e2e.db* && npx tsx scripts/dev.ts --port ${port}`,
		env: { DEV_DB_FILE: 'e2e.db' },
		ignoreHTTPSErrors: true,
		reuseExistingServer: false,
		timeout: 300_000,
		url: `${baseURL}/admin`,
	},
	workers: 1,
})
