/**
 * The desktop shell: registers the host's methods with ipcMain and adds the
 * features that only exist in an Electron window (window chrome, native
 * dialogs, macOS permission prompts, the updater and the desktop test).
 *
 * Every store, manager and service lives in host/roster.ts, which the browser
 * server shares.
 */
import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { DesktopPrototype } from '../desktop/prototype'
import { LocalDesktopTestWindow } from '../desktop/testWindow'
import { DesktopDiagnostics } from '../desktop/diagnostics'
import type { CallContext } from '../core/methods'
import { desktopAppInfo, desktopConfirm, desktopEvents, desktopSecretBox, desktopShell } from '../desktop/ports'
import { CHANNELS } from '../../../shared/ipc'
import { startRoster, type RosterHost } from '../host/roster'
import { bundledSkillsSource } from '../core/store/bundledSkills'
import { Updater, shouldCheckForUpdatesOnLaunch } from '../update/updater'
import { systemPermissionsFor } from '../desktop/permissions'
import { isPermissionKind } from '../../../shared/permissions'
import { registerVoiceModelProtocol } from '../desktop/voiceModelProtocol'

const desktop = new DesktopDiagnostics()
const permissions = systemPermissionsFor({
  check: () => desktop.check(),
  requestAccessibility: () => desktop.requestAccessibility(),
})
const desktopTest = new DesktopPrototype(() => new LocalDesktopTestWindow(), (nonce) => desktop.typeTest(nonce))
let desktopConfirmationPending = false

let host: RosterHost | null = null

/**
 * Built after startup, because app.getVersion() and the downloads path are
 * only meaningful once Electron is ready.
 */
let updater: Updater | null = null

function requireUpdater(): Updater {
  if (!updater) throw new Error('updater is not initialised')
  return updater
}

/**
 * Starts the app's stores and services, then registers the IPC channels that
 * reach them. Rejects when the roster cannot be opened, so the caller can say why.
 */
export async function initStores(): Promise<void> {
  host = await startRoster({
    events: desktopEvents,
    shell: desktopShell,
    secretBox: desktopSecretBox,
    bundledSkillsDir: bundledSkillsSource(app.isPackaged, process.resourcesPath, process.cwd()),
    voiceModelsDir: join(desktopAppInfo.userDataDir(), 'voice-models'),
    onVoiceModels: registerVoiceModelProtocol,
  })

  // A native confirmation before the desktop test types into the screen.
  host.sessionManager.testLocalDesktop = async (agentName) => {
    if (desktopConfirmationPending) throw new Error('A desktop test confirmation is already pending.')
    desktopConfirmationPending = true
    try {
      const { response } = await dialog.showMessageBox({
        type: 'question', title: 'Run local desktop test?',
        message: `${agentName} wants to test local keyboard control.`,
        detail: 'Roster will open a disposable window, type a fixed test phrase, and return that window’s screenshot and read-back text to the agent. Leave the test window focused; close it to stop.',
        buttons: ['Cancel', 'Run test'], defaultId: 0, cancelId: 0,
      })
      if (response !== 1) throw new Error('User declined desktop test.')
      return await desktopTest.run()
    } finally { desktopConfirmationPending = false }
  }

  registerIpc(host)

  // ROSTER_RELEASE_URL points the check at a stand-in release, which is the
  // only way to exercise the offer/download path before one is published.
  const releaseUrl = process.env['ROSTER_RELEASE_URL']

  updater = new Updater({
    currentVersion: desktopAppInfo.version(),
    arch: process.arch,
    downloadDir: desktopAppInfo.downloadsDir(),
    fetch: globalThis.fetch,
    disabled: process.env['ROSTER_CUSTOMISED'] === '1',
    ...(releaseUrl ? { releaseUrl } : {}),
  })
  updater.subscribe((state) => desktopEvents.broadcast(CHANNELS.updateStatus, state))
}

/**
 * The check that runs on launch.
 *
 * Silent, so a laptop that happens to be offline says nothing rather than
 * opening with an error. Skipped in development, where the running version
 * comes from package.json and there is no installed bundle to replace —
 * ROSTER_UPDATE_CHECK=1 forces it for testing the flow; 0 suppresses it for
 * local packaged development launched through Launch Services.
 */
export function checkForUpdatesOnLaunch(): void {
  if (!shouldCheckForUpdatesOnLaunch(desktopAppInfo.isPackaged(), process.env['ROSTER_UPDATE_CHECK'], process.env['ROSTER_CUSTOMISED'])) return
  void updater?.check({ silent: true })
}

function registerIpc(running: RosterHost): void {
  const events = desktopEvents

  // Every core and host method is registered once, here, on the desktop transport.
  // The browser server registers the same table over HTTP.
  for (const [channel, spec] of Object.entries(running.methods)) {
    const ctx = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): CallContext => ({
      confirm: desktopConfirm(e.sender),
      shell: desktopShell,
      events,
    })
    if (spec.kind === 'invoke') {
      ipcMain.handle(channel, (e, ...args: unknown[]) => spec.run(ctx(e), ...args))
    } else {
      ipcMain.on(channel, (e, ...args: unknown[]) => {
        void spec.run(ctx(e), ...args)
      })
    }
  }

  // Desktop-only: the window chrome, native dialogs, the OS permission prompts,
  // and the updater. None of these belong in the core.
  ipcMain.handle(CHANNELS.desktopCheck, () => desktop.check())
  ipcMain.handle(CHANNELS.desktopRequestAccessibility, () => desktop.requestAccessibility())
  ipcMain.handle(CHANNELS.desktopTest, () => desktopTest.run())
  ipcMain.on(CHANNELS.windowMinimize, (e) => BrowserWindow.fromWebContents(e.sender)?.minimize())
  ipcMain.on(CHANNELS.windowMaximize, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win) return
    win.isMaximized() ? win.unmaximize() : win.maximize()
  })
  ipcMain.on(CHANNELS.windowClose, (e) => BrowserWindow.fromWebContents(e.sender)?.close())

  ipcMain.handle(CHANNELS.permissionsStatus, () => permissions.status())
  // The renderer is untrusted input, so a kind is checked here as well as in
  // the service: nothing but the three named permissions can be asked for.
  ipcMain.handle(CHANNELS.permissionsRequest, (_e, kind: unknown) => {
    if (!isPermissionKind(kind)) throw new Error('Unknown permission.')
    return permissions.request(kind)
  })
  ipcMain.handle(CHANNELS.permissionsOpenSettings, (_e, kind: unknown) => {
    if (!isPermissionKind(kind)) throw new Error('Unknown permission.')
    return permissions.openSettings(kind)
  })

  ipcMain.handle(CHANNELS.updateVersion, () => desktopAppInfo.version())
  ipcMain.handle(CHANNELS.updateCheck, () => requireUpdater().check())
  ipcMain.handle(CHANNELS.updateDownload, () => requireUpdater().download())

  ipcMain.handle(CHANNELS.updateInstall, async () => {
    const state = requireUpdater().current()
    if (state.status !== 'ready') return

    // Opening the DMG mounts it and brings up its window; the user drags
    // Roster across. An unsigned build cannot replace itself in place.
    const error = await desktopShell.openPath(state.path)
    // openPath reports failure by returning a message rather than throwing,
    // so a silent no-op here would look like nothing happened.
    if (error) desktopShell.showItemInFolder(state.path)
  })

  ipcMain.handle(CHANNELS.dialogChooseDirectory, async (e, current?: string) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
      ...(current !== undefined && current !== '' ? { defaultPath: current } : {}),
    }

    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)

    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
}

export function disposeStores(): void {
  host?.dispose()
  host = null
}
