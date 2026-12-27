import { describe, expect, it, vi } from 'vitest'
import { rosterMethods, type CallContext, type RosterServices } from '../../../electron/main/core/methods'
import { CHANNELS } from '../../../shared/ipc'

/** Services that answer from in-memory fakes, so each method is exercised without a database. */
function fakeServices(overrides: Partial<Record<string, unknown>> = {}) {
  const unused = () => {
    throw new Error('not wired in this test')
  }
  const services = {
    agents: { findAll: vi.fn(() => [{ id: 'a1' }]), findById: vi.fn(() => null), create: vi.fn(), update: vi.fn() },
    skills: { findAll: vi.fn(() => []), pathOf: vi.fn(() => null), removeSkill: vi.fn() },
    mcp: { findAll: vi.fn(() => []) },
    projectNotes: { read: vi.fn(() => 'notes') },
    pty: { close: vi.fn(), open: vi.fn(), write: vi.fn(), resize: vi.fn() },
    sessions: () => ({ findById: vi.fn(() => null), listAll: vi.fn(() => []) }),
    manager: unused,
    usage: () => null,
    projects: unused,
    projectRepos: unused,
    tasks: unused,
    mentions: unused,
    plans: unused,
    planFlow: unused,
    notionSettings: unused,
    notionAuth: unused,
    notionClient: () => null,
    notionPages: unused,
    ...overrides,
  }
  return services as unknown as RosterServices
}

function ctx(answer = false) {
  const confirm = vi.fn(async () => answer)
  const broadcast = vi.fn()
  const context: CallContext = {
    confirm: { confirm },
    shell: { openExternal: vi.fn(), showItemInFolder: vi.fn(), openPath: vi.fn(async () => ''), trash: vi.fn(async () => undefined) },
    events: { broadcast },
  }
  return { context, confirm, broadcast }
}

describe('core method table', () => {
  it('is keyed by IPC channel, so each shell registers the same names', () => {
    const table = rosterMethods(fakeServices())
    for (const channel of [CHANNELS.agentsList, CHANNELS.sessionsSend, CHANNELS.tasksComment, CHANNELS.ptyWrite]) {
      expect(table[channel]).toBeDefined()
    }
  })

  it('marks fire-and-forget channels as send and the rest as invoke', () => {
    const table = rosterMethods(fakeServices())
    expect(table[CHANNELS.ptyWrite]?.kind).toBe('send')
    expect(table[CHANNELS.ptyResize]?.kind).toBe('send')
    expect(table[CHANNELS.agentsList]?.kind).toBe('invoke')
  })

  it('answers agents.list from the agent store', async () => {
    const services = fakeServices()
    const { context } = ctx()
    const result = await rosterMethods(services)[CHANNELS.agentsList]!.run(context)
    expect(result).toEqual([{ id: 'a1' }])
  })

  it('refuses to delete an unarchived session before asking anyone', async () => {
    const session = { id: 's1', archivedAt: null, agentId: 'a1', title: 'x' }
    const services = fakeServices({ sessions: () => ({ findById: () => session }) })
    const { context, confirm } = ctx(true)
    await expect(rosterMethods(services)[CHANNELS.sessionsDelete]!.run(context, 's1')).rejects.toThrow(
      'Archive the session before deleting it.',
    )
    expect(confirm).not.toHaveBeenCalled()
  })

  it('does not delete an archived session when the person cancels', async () => {
    const session = { id: 's1', archivedAt: 1, agentId: 'a1', title: 'x', name: null }
    const removeSpy = vi.fn()
    const services = fakeServices({ sessions: () => ({ findById: () => session, delete: removeSpy }) })
    const { context, confirm, broadcast } = ctx(false)
    const result = await rosterMethods(services)[CHANNELS.sessionsDelete]!.run(context, 's1')
    expect(result).toBe(false)
    expect(confirm).toHaveBeenCalledOnce()
    expect(broadcast).not.toHaveBeenCalled()
    expect(removeSpy).not.toHaveBeenCalled()
  })

  it('asks before deleting a skill, and keeps it when the person cancels', async () => {
    const services = fakeServices()
    const { context, confirm } = ctx(false)
    const result = await rosterMethods(services)[CHANNELS.skillsRemoveSkill]!.run(context, 'writing')
    expect(result).toBe(false)
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Delete "writing"?', confirmLabel: 'Delete' }),
    )
  })

  it('reveals a skill through the shell port, not Electron', async () => {
    const services = fakeServices({ skills: { findAll: () => [], pathOf: () => '/tmp/skill' } })
    const { context } = ctx()
    await rosterMethods(services)[CHANNELS.skillsReveal]!.run(context, 'writing')
    expect(context.shell.showItemInFolder).toHaveBeenCalledWith('/tmp/skill')
  })

  it('rejects an unknown default agent when creating a project', () => {
    const services = fakeServices()
    const { context } = ctx()
    expect(() =>
      rosterMethods(services)[CHANNELS.projectsCreate]!.run(context, { name: 'P', defaultAgentId: 'ghost' }),
    ).toThrow('no agent "ghost" to use as the default')
  })

  it('answers every repository change with the whole list and broadcasts it', () => {
    const repos = [{ id: 'r1', projectId: 'p1' }]
    const services = fakeServices({
      projectRepos: () => ({
        add: vi.fn(),
        listByProject: () => repos,
      }),
    })
    const { context, broadcast } = ctx()
    const answer = rosterMethods(services)[CHANNELS.projectsReposAdd]!.run(context, { projectId: 'p1' })
    expect(answer).toEqual(repos)
    expect(broadcast).toHaveBeenCalledWith(CHANNELS.tasksEvent, {
      type: 'project-repos',
      projectId: 'p1',
      repos,
    })
  })

  it('throws the same message as before when a store is not yet built', () => {
    const services = fakeServices({
      sessions: () => {
        throw new Error('session store is not initialised')
      },
    })
    const { context } = ctx()
    expect(() => rosterMethods(services)[CHANNELS.sessionsListAll]!.run(context)).toThrow(
      'session store is not initialised',
    )
  })

  it('returns the sign-in URL it opened, so a browser shell can navigate to it', async () => {
    const { context, } = ctx()
    const services = fakeServices({
      notionClient: () => ({ beginAuthorization: vi.fn(async () => 'https://mcp.notion.com/authorize?x=1'), close: vi.fn() }),
    })

    const url = await rosterMethods(services)[CHANNELS.notionBeginAuth]!.run(context)

    expect(url).toBe('https://mcp.notion.com/authorize?x=1')
    expect(context.shell.openExternal).toHaveBeenCalledWith('https://mcp.notion.com/authorize?x=1')
  })

  it('opens a session with the default title when the caller sends null for it, as JSON does for undefined', async () => {
    const { context } = ctx()
    const create = vi.fn(() => ({ id: 's1' }))
    const services = fakeServices({ manager: () => ({ create }) })

    await rosterMethods(services)[CHANNELS.sessionsCreate]!.run(context, 'a1', null, null)

    expect(create).toHaveBeenCalledWith('a1', undefined, null, null)
  })
})
