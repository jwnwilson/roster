import { describe, expect, test } from 'vitest'
import { defaultShell } from '@main/pty/manager'

/** A filesystem where only the listed paths exist. */
const onlyExists = (...paths: string[]) => (path: string) => paths.includes(path)

describe('defaultShell', () => {
  test('uses the login shell when SHELL is set, on every platform', () => {
    expect(defaultShell('linux', { SHELL: '/usr/bin/fish' }, onlyExists())).toBe('/usr/bin/fish')
    expect(defaultShell('darwin', { SHELL: '/bin/bash' }, onlyExists())).toBe('/bin/bash')
  })

  test('keeps /bin/zsh on macOS when SHELL is unset, as the desktop app always has', () => {
    expect(defaultShell('darwin', {}, onlyExists('/bin/bash', '/bin/sh'))).toBe('/bin/zsh')
  })

  test('never falls back to /bin/zsh on Linux when SHELL is unset', () => {
    const shell = defaultShell('linux', {}, onlyExists('/bin/zsh', '/bin/bash', '/bin/sh'))
    expect(shell).not.toBe('/bin/zsh')
    expect(shell).toBe('/bin/bash')
  })

  test('falls back to sh on Linux when bash is not installed', () => {
    expect(defaultShell('linux', {}, onlyExists('/bin/sh'))).toBe('/bin/sh')
  })

  test('uses COMSPEC, then powershell, on Windows', () => {
    expect(defaultShell('win32', { COMSPEC: 'C:\\cmd.exe' }, onlyExists())).toBe('C:\\cmd.exe')
    expect(defaultShell('win32', {}, onlyExists())).toBe('powershell.exe')
  })
})
