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
}

const DESKTOP: PlatformCapabilities = {
  windowChrome: true,
  updates: true,
  systemPermissions: true,
  desktopTests: true,
}

const BROWSER: PlatformCapabilities = {
  windowChrome: false,
  updates: false,
  systemPermissions: false,
  desktopTests: false,
}

let browser = false

/** Called once by the browser bridge, before the app renders. */
export function markBrowserPlatform(): void {
  browser = true
}

/** The desktop unless the browser bridge was installed. */
export function platformCapabilities(): PlatformCapabilities {
  return browser ? BROWSER : DESKTOP
}
