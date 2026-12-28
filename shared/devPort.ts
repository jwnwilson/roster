/**
 * The renderer dev server's port.
 *
 * The official app leaves this unset and keeps Vite's default, 5173. A second
 * Roster run beside it (a customised copy, or a second checkout) sets
 * ROSTER_DEV_PORT to a port of its own. Read by electron.vite.config.ts, which
 * is why it lives in shared/ rather than in the main process.
 */
export const DEFAULT_DEV_PORT = 5173

export function parseDevPort(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_DEV_PORT
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`ROSTER_DEV_PORT must be a TCP port from 1 to 65535, got "${value}"`)
  }
  return port
}
