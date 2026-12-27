import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The core is the part of the main process that a browser server will also
 * host. It must never reach for Electron, or for either shell's adapters:
 * anything it needs from the outside arrives through a port.
 */
const CORE = resolve('electron/main/core')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return path.endsWith('.ts') ? [path] : []
  })
}

/** Every module specifier the file imports, re-exports, or requires. */
function specifiers(source: string): string[] {
  const pattern = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s*['"]([^'"]+)['"]/gm
  return [...source.matchAll(pattern)].map((match) => match[1] ?? match[2] ?? match[3] ?? match[4] ?? '')
}

describe('core boundary', () => {
  const files = sourceFiles(CORE)

  it('has a core to check', () => {
    expect(files.map((file) => relative(CORE, file))).toContain('ports.ts')
  })

  it.each(files.map((file) => [relative(CORE, file), file]))('%s does not import Electron or an adapter', (_name, file) => {
    const forbidden = specifiers(readFileSync(file, 'utf8')).filter(
      (spec) =>
        spec === 'electron' ||
        spec.startsWith('electron/') ||
        spec.includes('/desktop/') ||
        spec.includes('/ipc/') ||
        spec.startsWith('../desktop') ||
        spec.startsWith('../ipc'),
    )
    expect(forbidden).toEqual([])
  })

  it('notices a forbidden import when one is written', () => {
    const sample = [
      "import { app } from 'electron'",
      "import type { X } from '../desktop/ports'",
      "const e = await import('electron')",
      "const r = require('electron')",
      "import './side-effect'",
    ].join('\n')
    expect(specifiers(sample)).toEqual(['electron', '../desktop/ports', 'electron', 'electron', './side-effect'])
  })

  // Carried from main (stall sweeper): the matcher itself must see every form
  // a forbidden import can take, or the checks above prove nothing.
  it('notices a forbidden import when one is written', () => {
    const sample = [
      "import { app } from 'electron'",
      "import type { X } from '../desktop/ports'",
      "const e = await import('electron')",
      "const r = require('electron')",
      "import './side-effect'",
    ].join('\n')
    expect(specifiers(sample)).toEqual(['electron', '../desktop/ports', 'electron', 'electron', './side-effect'])
  })
})

/**
 * Runners are the harnesses that drive Claude, Codex and Pi. They run in the
 * core process under both shells, so they must reach Electron only through a
 * port the shell sets, never by importing it, statically or dynamically.
 */
describe('electron/main/runners stays free of Electron', () => {
  const RUNNERS = resolve('electron/main/runners')

  it.each(sourceFiles(RUNNERS).map((file) => [relative(RUNNERS, file), file]))(
    '%s does not import Electron',
    (_name, file) => {
      const electron = specifiers(readFileSync(file, 'utf8')).filter(
        (spec) => spec === 'electron' || spec.startsWith('electron/'),
      )
      expect(electron).toEqual([])
    },
  )
})
