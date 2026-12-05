import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

/**
 * Board logic in core/ must stay free of Electron, so it can be exercised
 * without an app and so a second shell could reuse it. Anything that needs
 * the app belongs in desktop/ behind a port.
 */
describe('electron/main/core stays free of Electron', () => {
  const dir = join(process.cwd(), 'electron/main/core')

  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    test(`${file} does not import electron`, () => {
      const source = readFileSync(join(dir, file), 'utf8')
      expect(source).not.toMatch(/from\s+['"]electron['"]/)
      expect(source).not.toMatch(/require\(\s*['"]electron['"]\s*\)/)
    })
  }
})
