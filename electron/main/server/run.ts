/**
 * Process entry for the browser server: `npm run dev:web` runs this bundle.
 *
 * Configuration comes from the environment:
 *   ROSTER_HOME          where the roster lives (as for the desktop app)
 *   ROSTER_WEB_HOST      interface to listen on (default 127.0.0.1)
 *   ROSTER_WEB_PORT      port (default 7878)
 *   ROSTER_PUBLIC_URL    origin the browser uses (default http://localhost:<port>)
 *   ROSTER_RENDERER_DIR  built renderer (default ./out/renderer)
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startRosterServer } from './start'

const host = process.env['ROSTER_WEB_HOST'] ?? '127.0.0.1'
const port = Number(process.env['ROSTER_WEB_PORT'] ?? 7878)
const publicOrigin = process.env['ROSTER_PUBLIC_URL'] ?? `http://localhost:${port}`
const rendererDir = process.env['ROSTER_RENDERER_DIR'] ?? 'out/renderer'
const version = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version

startRosterServer({ host, port, publicOrigin, rendererDir, version })
  .then((running) => {
    process.stdout.write(`[roster] web app at ${running.url}\n`)
    const stop = (): void => {
      void running.close().finally(() => process.exit(0))
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })
  .catch((cause: unknown) => {
    process.stderr.write(`[roster] cannot start: ${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exit(1)
  })
