// Serves Roster to a browser at localhost, from the same build the desktop uses.
//
//   npm run dev:web                       serves http://localhost:7878
//   ROSTER_HOME=/tmp/roster-web npm run dev:web   keeps this roster apart from ~/roster
//   ROSTER_WEB_PORT=8080 npm run dev:web  picks another port
//
// The server runs under Electron's own Node, not the system one: better-sqlite3
// and node-pty are rebuilt for Electron's ABI by `npm install`, so only that
// runtime loads them.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const npm = process.env.npm_execpath
if (!npm) throw new Error('Start the browser app with npm run dev:web.')

/** Runs a child to completion, sharing this terminal. Rejects on failure. */
function run(command, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: 'inherit' })
    child.once('error', reject)
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))))
  })
}

// Always rebuild: a stale renderer would be served without complaint.
await run(process.execPath, [npm, 'run', 'build'])

const electron = createRequire(import.meta.url)('electron')
const server = join(root, 'out', 'main', 'server.js')
if (!existsSync(server)) throw new Error(`The server was not built at ${server}.`)

const child = spawn(electron, [server], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ROSTER_RENDERER_DIR: join(root, 'out', 'renderer'),
  },
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => child.kill(signal))
}
child.once('exit', (code, signal) => {
  process.exitCode = signal ? 1 : (code ?? 1)
})
