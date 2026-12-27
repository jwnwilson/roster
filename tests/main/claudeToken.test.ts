import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { ClaudeTokenStore } from '@main/auth/claudeToken'
import type { SecretBox } from '@main/notion/secretBox'

// A reversible stand-in for safeStorage: the real one needs the Electron runtime.
const BOX: SecretBox = {
  encrypt: (value) => `enc:${Buffer.from(value).toString('base64')}`,
  decrypt: (value) => {
    if (!value.startsWith('enc:')) throw new Error('not encrypted by this box')
    return Buffer.from(value.slice(4), 'base64').toString('utf8')
  },
}

let dir: string
let path: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roster-claude-token-'))
  path = join(dir, 'credentials', 'claude-token.enc')
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('ClaudeTokenStore', () => {
  test('reports nothing stored before a save', async () => {
    const store = new ClaudeTokenStore(path, BOX)

    expect(await store.has()).toBe(false)
    expect(await store.load()).toBeNull()
  })

  test('round-trips a saved token', async () => {
    const store = new ClaudeTokenStore(path, BOX)
    await store.save('  sk-ant-oat-example  ')

    expect(await store.has()).toBe(true)
    expect(await store.load()).toBe('sk-ant-oat-example')
  })

  test('never writes the token in plain text', async () => {
    const store = new ClaudeTokenStore(path, BOX)
    await store.save('sk-ant-oat-example')

    const onDisk = await readFile(path, 'utf8')
    expect(onDisk).not.toContain('sk-ant-oat-example')
  })

  test('refuses an empty token rather than storing it', async () => {
    const store = new ClaudeTokenStore(path, BOX)

    await expect(store.save('   ')).rejects.toThrow(/empty/)
    expect(await store.has()).toBe(false)
  })

  test('treats a file it cannot decrypt as absent', async () => {
    const store = new ClaudeTokenStore(path, BOX)
    await store.save('sk-ant-oat-example')

    const other = new ClaudeTokenStore(path, { ...BOX, decrypt: () => { throw new Error('denied') } })
    expect(await other.load()).toBeNull()
  })

  test('clear removes the saved token', async () => {
    const store = new ClaudeTokenStore(path, BOX)
    await store.save('sk-ant-oat-example')
    await store.clear()

    expect(await store.has()).toBe(false)
    expect(await store.load()).toBeNull()
  })

  test('clearing when nothing is stored is not an error', async () => {
    await expect(new ClaudeTokenStore(path, BOX).clear()).resolves.toBeUndefined()
  })
})
