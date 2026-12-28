import { join, resolve } from 'node:path'
import { bundledSkillsSource } from '../core/store/bundledSkills'
import { rosterHome } from '../core/store/paths'
import { PendingConfirmations } from '../core/confirm'
import type { ShellPort } from '../core/ports'
import { startRoster } from '../host/roster'
import { EventHub } from './events'
import { createRosterServer } from './http'
import { OAuthRedirects } from './callback'
import { OidcSession } from './auth'
import type { AuthSettings } from './config'
import { createAuthGate, type AuthGate } from './authRoutes'
import { readFileSync } from 'node:fs'
import { fileSecretBox } from './secretBox'

export interface RosterServerConfig {
  /** Interface to listen on. Loopback unless a deployment says otherwise. */
  host: string
  port: number
  /** The origin the browser uses, which Notion redirects back to. */
  publicOrigin: string
  /** Built renderer to serve. */
  rendererDir: string
  /** The app's version, shown in the browser's footer. */
  version: string
  /** The sealed-credentials key file. Defaults to secret.key under ROSTER_HOME. */
  secretKeyFile?: string
  /** Sign-in through Auth0. Absent, the server runs open: the local app. */
  auth?: AuthSettings
  /** Tests may stand in for the tenant's client secret; deployments read it from the file. */
  clientSecret?: string
  /** Tests may point the tenant at a local issuer. */
  issuer?: string
}

export interface RunningRosterServer {
  /** Where the app is served, e.g. http://localhost:7878. */
  url: string
  close(): Promise<void>
}

/**
 * What the browser server does for the core where a desktop would open a
 * window or the Finder. Links open in the person's browser, which the client
 * does itself; file operations that need a desktop are refused with a reason.
 */
export const webShell: ShellPort = {
  openExternal: async (url) => {
    process.stdout.write(`[roster] open ${url}\n`)
  },
  showItemInFolder: () => undefined,
  trash: async () => {
    throw new Error('Moving files to the Trash is not available in the browser.')
  },
  openPath: async () => 'Opening files is not available in the browser.',
}

/** The Roster server's origins: the public one, and the loopback names of the same port. */
export function allowedOrigins(config: Pick<RosterServerConfig, 'publicOrigin' | 'port'>): {
  hosts: string[]
  origins: string[]
} {
  const publicUrl = new URL(config.publicOrigin)
  const loopback = [`http://localhost:${config.port}`, `http://127.0.0.1:${config.port}`]
  return {
    hosts: [publicUrl.host, `localhost:${config.port}`, `127.0.0.1:${config.port}`],
    origins: [config.publicOrigin, ...loopback],
  }
}

/** Opens the roster under ROSTER_HOME and serves it over HTTP and WebSocket. */
export async function startRosterServer(config: RosterServerConfig): Promise<RunningRosterServer> {
  const events = new EventHub()
  const confirmations = new PendingConfirmations()
  const oauth = new OAuthRedirects(config.publicOrigin)
  const home = rosterHome()

  const host = await startRoster({
    events,
    shell: webShell,
    secretBox: fileSecretBox(config.secretKeyFile ?? join(home, 'secret.key')),
    bundledSkillsDir: bundledSkillsSource(false, '', process.cwd()),
    voiceModelsDir: join(home, 'voice-models'),
    notionRedirectBase: config.publicOrigin,
    notionCallbackListener: oauth.listen,
  })

  const auth: AuthGate | undefined = config.auth
    ? createAuthGate({
        publicOrigin: config.publicOrigin,
        oidc: new OidcSession({
          issuer: config.issuer ?? `https://${config.auth.domain}/`,
          clientId: config.auth.clientId,
          clientSecret: config.clientSecret ?? readFileSync(config.auth.clientSecretFile, 'utf8').trim(),
          redirectUri: `${config.publicOrigin}/auth/callback`,
          allowedEmails: config.auth.allowedEmails,
        }),
      })
    : undefined

  const { hosts, origins } = allowedOrigins(config)
  const app = createRosterServer({
    methods: host.methods,
    events,
    confirmations,
    shell: webShell,
    rendererDir: resolve(config.rendererDir),
    version: config.version,
    allowedHosts: hosts,
    allowedOrigins: origins,
    oauthRoute: (request, response) => oauth.route(request, response),
    ...(auth ? { auth } : {}),
    // Terminals are a shell on this machine: off whenever people sign in to it.
    terminals: config.auth === undefined,
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    app.server.once('error', rejectListen)
    app.server.listen(config.port, config.host, () => {
      app.server.off('error', rejectListen)
      resolveListen()
    })
  })

  return {
    url: config.publicOrigin,
    close: async () => {
      await app.close()
      host.dispose()
    },
  }
}
