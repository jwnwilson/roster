import { installPlatform } from './install'

/**
 * Resolves once the bridge exists, or once the browser has been sent to sign in.
 * The renderer waits for it, so no screen reads `window.roster` before it is there.
 */
export const platformReady: Promise<void> = installPlatform()
