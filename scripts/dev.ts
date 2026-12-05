/**
 * @description `npm run dev` – starts the Next.js dev app (admin at /admin). Billing runs on SQLite
 * with the dev_pay gateway; no keys needed.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = process.argv.includes('--port')
	? process.argv[process.argv.indexOf('--port') + 1]!
	: (process.env['PORT'] ?? '3000')
const child = spawn(
	path.join(root, 'node_modules', '.bin', 'next'),
	['dev', 'dev', '--port', port],
	{
		cwd: root,
		env: process.env,
		stdio: 'inherit',
	},
)
const stop = () => child.kill('SIGTERM')
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
child.on('exit', (code) => {
	process.exitCode = code ?? 0
})
