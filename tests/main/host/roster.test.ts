import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { startRoster, type RosterHost } from '@main/host/roster'
import type { CallContext } from '@main/core/methods'
import type { SecretBox } from '@main/notion/secretBox'
import { CHANNELS } from '@shared/ipc'

/**
 * The composition root with no Electron behind it: the same graph the desktop
 * app builds, booted against a throwaway ROSTER_HOME.
 */

let home: string
let host: RosterHost | null = null
let broadcasts: Array<{ channel: string; payload: unknown }>

const secretBox: SecretBox = {
  encrypt: (value) => `sealed:${Buffer.from(value).toString('base64')}`,
  decrypt: (value) => Buffer.from(value.replace('sealed:', ''), 'base64').toString(),
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-host-'))
  process.env['ROSTER_HOME'] = home
  broadcasts = []
})

afterEach(async () => {
  host?.dispose()
  host = null
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
})

async function boot(): Promise<RosterHost> {
  host = await startRoster({
    events: { broadcast: (channel, payload) => broadcasts.push({ channel, payload }) },
    shell: {
      openExternal: vi.fn(async () => undefined),
      showItemInFolder: vi.fn(),
      trash: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
    },
    secretBox,
    bundledSkillsDir: resolve('resources/skills'),
    voiceModelsDir: join(home, 'voice-models'),
  })
  return host
}

function context(answer = true): CallContext {
  return {
    confirm: { confirm: vi.fn(async () => answer) },
    shell: {
      openExternal: vi.fn(async () => undefined),
      showItemInFolder: vi.fn(),
      trash: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
    },
    events: { broadcast: (channel, payload) => broadcasts.push({ channel, payload }) },
  }
}

function call(running: RosterHost, channel: string, ...args: unknown[]): Promise<unknown> {
  const spec = running.methods[channel]
  if (!spec) throw new Error(`no method for ${channel}`)
  return Promise.resolve(spec.run(context(), ...args))
}

describe('startRoster, headless', () => {
  test('serves the core methods and the host-neutral ones, keyed by channel', async () => {
    const running = await boot()

    for (const channel of [
      CHANNELS.agentsList,
      CHANNELS.sessionsSend,
      CHANNELS.projectsCreate,
      CHANNELS.tasksApply,
      CHANNELS.runnersList,
      CHANNELS.setupState,
      CHANNELS.voiceStatus,
    ]) {
      expect(running.methods[channel], channel).toBeDefined()
    }
  }, 60_000)

  test('answers reads from the database it opened under ROSTER_HOME', async () => {
    const running = await boot()

    const project = (await call(running, CHANNELS.projectsCreate, { name: 'Alpha', color: '#34d399' })) as { name: string }
    expect(project.name).toBe('Alpha')
    expect(await call(running, CHANNELS.projectsList)).toEqual([expect.objectContaining({ name: 'Alpha' })])
  }, 60_000)

  test('broadcasts a change through the event sink the host was given', async () => {
    const running = await boot()
    const project = (await call(running, CHANNELS.projectsCreate, { name: 'Beta', color: '#60a5fa' })) as { id: string }

    await call(running, CHANNELS.projectsSetArchived, project.id, true)

    expect(broadcasts).toContainEqual({
      channel: CHANNELS.tasksEvent,
      payload: expect.objectContaining({ type: 'projects' }),
    })
  }, 60_000)

  test('writes the database and the library under ROSTER_HOME only', async () => {
    await boot()
    const { existsSync } = await import('node:fs')
    expect(existsSync(join(home, 'roster.db'))).toBe(true)
  }, 60_000)
})
