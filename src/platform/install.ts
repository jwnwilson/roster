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
export function installPlatform(target: { roster?: RosterApi } = window, origin = window.location.origin): void {
  if (target.roster) return
  target.roster = createWebApi({
    origin,
    confirm: requestConfirmation,
    askFolder: requestFolder,
    tabs: browserTabs,
  })
  markBrowserPlatform()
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
