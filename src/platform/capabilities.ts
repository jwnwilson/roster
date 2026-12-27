/**
 * What the shell the renderer is running in can do. A screen asks before it
 * shows a control that only one shell can honour; nothing else changes
 * between the desktop app and a browser.
 */
export interface PlatformCapabilities {
  /** The window's own minimise, maximise and close controls. */
  readonly windowChrome: boolean
  /** The app's update offer and its download and install steps. */
  readonly updates: boolean
  /** The macOS privacy permissions (screen, accessibility, microphone). */
  readonly systemPermissions: boolean
  /** The keyboard and screen check that types into the desktop. */
  readonly desktopTests: boolean
  /** A terminal on the machine that runs Roster. Off while sign-in is on. */
  readonly terminals: boolean
}

const DESKTOP: PlatformCapabilities = {
  windowChrome: true,
  updates: true,
  systemPermissions: true,
  desktopTests: true,
  terminals: true,
}

const BROWSER: PlatformCapabilities = {
  windowChrome: false,
  updates: false,
  systemPermissions: false,
  desktopTests: false,
  terminals: false,
}

let browser = false
let browserTerminals = false

/**
 * Called once by the browser bridge, before the app renders. The server says
 * whether terminals are served: they are off while sign-in is on.
 */
export function markBrowserPlatform(options: { terminals: boolean }): void {
  browser = true
  browserTerminals = options.terminals
}

/** The desktop unless the browser bridge was installed. */
export function platformCapabilities(): PlatformCapabilities {
  return browser ? { ...BROWSER, terminals: browserTerminals } : DESKTOP
}
