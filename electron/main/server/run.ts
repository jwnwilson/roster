/**
 * Process entry for the browser server: the image runs this bundle, and
 * `npm run dev:web` runs it too. Settings come from the environment; see
 * server/config.ts for each variable.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ConfigError, parseServerConfig } from './config'
import { startRosterServer } from './start'

let settings: ReturnType<typeof parseServerConfig>
try {
  settings = parseServerConfig(process.env)
} catch (cause) {
  if (cause instanceof ConfigError) {
    process.stderr.write(`[roster] cannot start:\n${cause.problems.map((p) => `  - ${p}`).join('\n')}\n`)
    process.exit(1)
  }
  throw cause
}

const version = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version

startRosterServer({
  host: settings.host,
  port: settings.port,
  publicOrigin: settings.publicOrigin,
  rendererDir: settings.rendererDir,
  secretKeyFile: settings.secretKeyFile,
  version,
  ...(settings.auth ? { auth: settings.auth } : {}),
})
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
