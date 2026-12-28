import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { augmentedEnv } from '@main/auth/probes'
import { detectRunner, type DetectDeps } from '@main/auth/detect'
import { piRunner } from '@main/runners/registry'

/**
 * Agent keys arrive as environment variables from the deployment's Secret.
 * Nothing reads them from a file, and each harness must see its own key.
 */

const KEYS = {
  ANTHROPIC_API_KEY: 'sk-ant-secret-from-the-k8s-secret',
  OPENAI_API_KEY: 'sk-openai-secret-from-the-k8s-secret',
  GEMINI_API_KEY: 'gemini-secret-from-the-k8s-secret',
} as const

const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const name of Object.keys(KEYS)) saved[name] = process.env[name]
  Object.assign(process.env, KEYS)
})
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('the keys a harness is started with', () => {
  test('every harness process inherits the key from its environment', () => {
    const env = augmentedEnv()

    expect(env['ANTHROPIC_API_KEY']).toBe(KEYS.ANTHROPIC_API_KEY)
    expect(env['OPENAI_API_KEY']).toBe(KEYS.OPENAI_API_KEY)
    expect(env['GEMINI_API_KEY']).toBe(KEYS.GEMINI_API_KEY)
  })

  test('a CLI signs in from its environment key alone, with no credentials file on disk', async () => {
    const noFiles: DetectDeps = {
      which: async (command) => `/usr/local/bin/${command}`,
      version: async () => '1.0.0',
      readFile: async () => null,
      claudeTokenStored: async () => false,
      env: { ...KEYS },
    }

    expect((await detectRunner('claude', noFiles)).auth).toBe('api-key')
    expect((await detectRunner('codex', noFiles)).auth).toBe('api-key')
  })

  test('pi counts a provider as signed in from the environment key, with no login on the machine', async () => {
    // A home with no Pi login in it, so only the environment can answer.
    const home = await mkdtemp(join(tmpdir(), 'roster-keys-home-'))
    const previousHome = process.env['HOME']
    process.env['HOME'] = home
    try {
      const status = await piRunner().detect()

      expect(status.ready).toBe(true)
      expect(status.auth).toBe('api-key')
    } finally {
      process.env['HOME'] = previousHome
      await rm(home, { recursive: true, force: true })
    }
  }, 30_000)
})
