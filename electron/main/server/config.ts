import { join } from 'node:path'
import { homedir } from 'node:os'

/** Raised for a deployment that would run wrongly. Carries every problem at once. */
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(problems.join('\n'))
  }
}

/** Sign-in settings. Present only when Auth0 is configured for this deployment. */
export interface AuthSettings {
  domain: string
  clientId: string
  /** A file, typically a mounted Kubernetes Secret, holding the client secret. */
  clientSecretFile: string
}

export interface ServerSettings {
  /** Interface to listen on. */
  host: string
  port: number
  /** The origin the browser uses, which sign-in and Notion redirect back to. */
  publicOrigin: string
  rendererDir: string
  /** The sealed-credentials key file. */
  secretKeyFile: string
  /** Lower-cased. Only these people may sign in once auth is on. */
  allowedEmails: readonly string[]
  /** Null while the server is not configured for Auth0. */
  auth: AuthSettings | null
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Reads the server's settings from the environment, once, at boot. Every
 * problem is collected and thrown together, so one failed start says what to fix.
 */
export function parseServerConfig(env: NodeJS.ProcessEnv): ServerSettings {
  const problems: string[] = []

  const host = env['ROSTER_WEB_HOST'] ?? '127.0.0.1'
  const port = parsePort(env['ROSTER_WEB_PORT'], problems)
  const loopback = LOOPBACK_HOSTS.has(host)

  const publicOrigin = parsePublicOrigin(env['ROSTER_PUBLIC_URL'], port, loopback, problems)

  const allowedEmails = parseEmails(env['ROSTER_ALLOWED_EMAILS'], problems)
  const auth = parseAuth(env, problems)

  if (problems.length > 0) throw new ConfigError(problems)

  const home = env['ROSTER_HOME'] ?? join(homedir(), 'roster')
  return {
    host,
    port,
    publicOrigin,
    rendererDir: env['ROSTER_RENDERER_DIR'] ?? 'out/renderer',
    secretKeyFile: env['ROSTER_SECRET_KEY_FILE'] ?? join(home, 'secret.key'),
    allowedEmails,
    auth,
  }
}

function parsePort(raw: string | undefined, problems: string[]): number {
  if (raw === undefined) return 7878
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    problems.push(`ROSTER_WEB_PORT must be a port number from 1 to 65535, not "${raw}".`)
    return 7878
  }
  return port
}

function parsePublicOrigin(raw: string | undefined, port: number, loopback: boolean, problems: string[]): string {
  if (raw === undefined) {
    if (!loopback) {
      problems.push('ROSTER_PUBLIC_URL is required when the server listens beyond loopback, so sign-in can redirect back to it.')
    }
    return `http://localhost:${port}`
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    problems.push(`ROSTER_PUBLIC_URL is not a URL: "${raw}".`)
    return `http://localhost:${port}`
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    problems.push('ROSTER_PUBLIC_URL must be an origin only (no path, query or fragment).')
  }
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1'
  if (url.protocol !== 'https:' && !isLocal) {
    problems.push('ROSTER_PUBLIC_URL must be https for any host other than localhost.')
  }
  return url.origin
}

function parseEmails(raw: string | undefined, problems: string[]): string[] {
  const emails = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '')
  for (const email of emails) {
    if (!EMAIL.test(email)) problems.push(`ROSTER_ALLOWED_EMAILS has an entry that is not an email address: "${email}".`)
  }
  return emails
}

function parseAuth(env: NodeJS.ProcessEnv, problems: string[]): AuthSettings | null {
  const domain = env['ROSTER_AUTH0_DOMAIN']
  const clientId = env['ROSTER_AUTH0_CLIENT_ID']
  const clientSecretFile = env['ROSTER_AUTH0_CLIENT_SECRET_FILE']
  if (domain === undefined && clientId === undefined && clientSecretFile === undefined) return null

  if (domain === undefined || clientId === undefined || clientSecretFile === undefined) {
    problems.push('Auth0 needs ROSTER_AUTH0_DOMAIN, ROSTER_AUTH0_CLIENT_ID and ROSTER_AUTH0_CLIENT_SECRET_FILE together.')
  }
  if (!env['ROSTER_ALLOWED_EMAILS']?.trim()) {
    problems.push('Auth0 needs ROSTER_ALLOWED_EMAILS: sign-up is open to nobody but the people listed.')
  }
  if (domain !== undefined && clientId !== undefined && clientSecretFile !== undefined) {
    // Sign-in itself is built in step 3. Until then a configured deployment is refused, not served open.
    problems.push('Auth0 sign-in is not available in this build yet. Remove the ROSTER_AUTH0_* settings to run without sign-in.')
    return { domain, clientId, clientSecretFile }
  }
  return null
}
