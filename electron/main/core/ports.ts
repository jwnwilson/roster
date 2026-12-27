/**
 * What the core needs from whichever shell hosts it.
 *
 * The desktop app implements these over Electron (electron/main/desktop/ports.ts);
 * the browser server will implement them over HTTP and WebSocket. Nothing in
 * this directory may import Electron — see tests/main/core/boundary.test.ts.
 */

/** Pushes an event to every place that is listening for it. */
export interface EventSink {
  broadcast(channel: string, payload: unknown): void
}

/** A yes/no question put to the person before something is destroyed. */
export interface ConfirmRequest {
  message: string
  detail: string
  /** The label of the affirmative button; Cancel is always the other one. */
  confirmLabel: string
}

/**
 * Resolves true only when the person chose the affirmative action. A shell
 * that cannot ask (no window to show a prompt on) must resolve false.
 */
export interface ConfirmPort {
  confirm(request: ConfirmRequest): Promise<boolean>
}

/** Things a shell does on the core's behalf that have no portable equivalent. */
export interface ShellPort {
  openExternal(url: string): Promise<void>
  showItemInFolder(path: string): void
  /** Moves a file or folder to the person's Trash, where it can be recovered. */
  trash(path: string): Promise<void>
  /** Resolves to an error message, or an empty string on success. */
  openPath(path: string): Promise<string>
}

/** Facts about the running shell and the machine it is on. */
export interface AppInfoPort {
  version(): string
  downloadsDir(): string
  userDataDir(): string
  isPackaged(): boolean
}
