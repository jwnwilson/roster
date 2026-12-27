import type { RosterApi } from '@shared/ipc'
import { createWebApi, type BrowserTabs } from './webApi'
import { requestConfirmation, requestFolder } from './ask'
import { markBrowserPlatform } from './capabilities'

/**
 * Makes `window.roster` exist before the app renders. Inside the desktop app
 * the preload has already put it there and is used as it is. In a browser,
 * the same surface is built over HTTP and WebSocket against the server that
 * served this page. The renderer does not know which one it has.
 */
export interface InstallOptions {
  target?: { roster?: RosterApi }
  origin?: string
  fetch?: typeof fetch
  /** Where a visitor who is not signed in is sent. */
  redirect?: (path: string) => void
}

/** What the server says about sign-in: whether it is on, and this browser's session if any. */
interface SessionState {
  auth: boolean
  authenticated: boolean
  csrf: string | null
  terminals?: boolean
}

export async function installPlatform(options: InstallOptions = {}): Promise<void> {
  const target = options.target ?? window
  if (target.roster) return
  const origin = options.origin ?? window.location.origin
  const session = await readSession(options.fetch ?? window.fetch.bind(window), origin)
  if (session.auth && !session.authenticated) {
    ;(options.redirect ?? ((path) => window.location.assign(path)))('/auth/login')
    return
  }
  target.roster = createWebApi({
    origin,
    confirm: requestConfirmation,
    askFolder: requestFolder,
    tabs: browserTabs,
    csrf: session.csrf ?? undefined,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  markBrowserPlatform({ terminals: session.terminals !== false })
}

/**
 * Asks the server whether sign-in is on. If the server cannot be reached, the
 * app starts without a session and shows its own loading state, as it did before.
 */
async function readSession(fetchFn: typeof fetch, origin: string): Promise<SessionState> {
  try {
    const response = await fetchFn(`${origin}/api/session`, { credentials: 'same-origin' })
    if (!response.ok) return { auth: false, authenticated: true, csrf: null }
    return (await response.json()) as SessionState
  } catch {
    return { auth: false, authenticated: true, csrf: null }
  }
}

/** The page's own tabs. A tab opened on the click is the one a sign-in lands in. */
const browserTabs: BrowserTabs = {
  open: () => window.open('about:blank', '_blank'),
  navigate: (url, tab) => {
    if (tab instanceof Window) tab.location.href = url
    else window.open(url, '_blank', 'noopener')
  },
  discard: (tab) => {
    if (tab instanceof Window) tab.close()
  },
}
