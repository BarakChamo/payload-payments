/**
 * @description `npm run dev` – starts the Next.js dev app (admin at /admin). Billing runs on SQLite
 * with the dev_pay gateway; no keys needed.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const flag = process.argv.indexOf('--port')
const port = (flag === -1 ? undefined : process.argv[flag + 1]) ?? process.env['PORT'] ?? '3000'
const child = spawn(
	path.join(root, 'node_modules', '.bin', 'next'),
	['dev', 'dev', '--port', port],
	{
		cwd: root,
		env: process.env,
		stdio: 'inherit',
	},
)
const stop = () => {
	child.kill('SIGTERM')
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
child.on('exit', (code) => {
	process.exitCode = code ?? 0
})
