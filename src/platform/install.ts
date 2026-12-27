import type { RosterApi } from '@shared/ipc'
import { createWebApi } from './webApi'
import { markBrowserPlatform } from './capabilities'

/**
 * Makes `window.roster` exist before the app renders. Inside the desktop app
 * the preload has already put it there and is used as it is. In a browser,
 * the same surface is built over HTTP and WebSocket against the server that
 * served this page. The renderer does not know which one it has.
 */
export function installPlatform(target: { roster?: RosterApi } = window, origin = window.location.origin): void {
  if (target.roster) return
  target.roster = createWebApi({ origin })
  markBrowserPlatform()
}
