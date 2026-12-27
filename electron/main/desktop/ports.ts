import { app, BrowserWindow, dialog, safeStorage, shell, type WebContents } from 'electron'
import type { AppInfoPort, ConfirmPort, EventSink, ShellPort } from '../core/ports'
import type { SecretBox } from '../notion/secretBox'

/** Every window hears every event; the renderer filters what it cares about. */
export const desktopEvents: EventSink = {
  broadcast(channel, payload) {
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(channel, payload)
    }
  },
}

/**
 * A native sheet attached to the window that asked, so it cannot be skipped
 * from the renderer and sits where the person is already looking.
 */
export function desktopConfirm(sender: WebContents): ConfirmPort {
  return {
    async confirm(request) {
      const win = BrowserWindow.fromWebContents(sender)
      const options: Electron.MessageBoxOptions = {
        type: 'warning',
        buttons: ['Cancel', request.confirmLabel],
        defaultId: 0,
        cancelId: 0,
        message: request.message,
        detail: request.detail,
      }
      const result = win
        ? await dialog.showMessageBox(win, options)
        : await dialog.showMessageBox(options)
      return result.response === 1
    },
  }
}

export const desktopShell: ShellPort = {
  openExternal: (url) => shell.openExternal(url),
  showItemInFolder: (path) => shell.showItemInFolder(path),
  trash: (path) => shell.trashItem(path),
  openPath: (path) => shell.openPath(path),
}

/**
 * Notion credentials are sealed with the OS keychain. Without it there is no
 * safe place to keep them, so the sign-in fails rather than storing in clear.
 */
export const desktopSecretBox: SecretBox = {
  encrypt: (value) => {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure OS credential storage is unavailable; Notion cannot be connected.')
    }
    return safeStorage.encryptString(value).toString('base64')
  },
  decrypt: (value) => safeStorage.decryptString(Buffer.from(value, 'base64')),
}

export const desktopAppInfo: AppInfoPort = {
  version: () => app.getVersion(),
  downloadsDir: () => app.getPath('downloads'),
  userDataDir: () => app.getPath('userData'),
  isPackaged: () => app.isPackaged,
}
