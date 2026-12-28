import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { fileSecretBox } from '@main/server/secretBox'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roster-key-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('fileSecretBox', () => {
  test('round-trips a credential and never stores it in the clear', () => {
    const box = fileSecretBox(join(dir, 'secret.key'))

    const sealed = box.encrypt('{"access_token":"secret-value"}')

    expect(sealed).not.toContain('secret-value')
    expect(box.decrypt(sealed)).toBe('{"access_token":"secret-value"}')
  })

  test('refuses a sealed value that was altered', () => {
    const box = fileSecretBox(join(dir, 'secret.key'))
    const [version, iv, tag, body] = box.encrypt('payload').split('.') as [string, string, string, string]
    const flipped = Buffer.from(body, 'base64')
    flipped[0] = (flipped[0] ?? 0) ^ 0xff

    expect(() => box.decrypt([version, iv, tag, flipped.toString('base64')].join('.'))).toThrow()
  })

  test('creates the key owner-only on first use and reuses it afterwards', async () => {
    const keyPath = join(dir, 'nested', 'secret.key')
    const sealed = fileSecretBox(keyPath).encrypt('kept')

    const key = await readFile(keyPath)
    expect(key.length).toBe(32)
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600)
    expect(fileSecretBox(keyPath).decrypt(sealed)).toBe('kept')
  })

  test('refuses a key file that is not 32 bytes', async () => {
    const keyPath = join(dir, 'secret.key')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(keyPath, 'too short')

    expect(() => fileSecretBox(keyPath)).toThrow(/32 bytes/)
  })
})
