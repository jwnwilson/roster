import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Agent } from '@shared/types'
import { contextWindowFor } from '@shared/models'
import { CustomRunner } from '@main/runners/custom'
import { CodexRunner, codexPermissionOverrides } from '@main/runners/codex'
import { allRunners, getRunner, isBuiltinRunner, registerCustomRunners } from '@main/runners/registry'
import {
  ClaudeRunner,
  claudeSkillOptions,
  withAdditionalRoots,
  describeCommand,
  shouldAutoApprove,
} from '@main/runners/claude'
import type { RunnerEvent, StartOptions } from '@main/runners/types'
import { rosterHome, worktreesDir } from '@main/core/store/paths'
import { ROSTER_PLUGIN_NAME } from '@main/core/store/skillPlugin'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'roster-runner-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function options(overrides: Partial<StartOptions> = {}): StartOptions {
  return {
    cwd: dir,
    model: 'my-model',
    systemPrompt: '',
    skills: [],
    mcpServers: {},
    signal: new AbortController().signal,
    ...overrides,
  }
}

async function collect(iterable: AsyncIterable<RunnerEvent>): Promise<RunnerEvent[]> {
  const events: RunnerEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

/** A CLI that prints the argv it was given, one JSON line per argument. */
async function argvEchoCli(): Promise<string> {
  const path = join(dir, 'argv-cli.js')
  await writeFile(
    path,
    `#!/usr/bin/env node\nfor (const text of process.argv.slice(2)) console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text } }))\n`,
    'utf8',
  )
  await chmod(path, 0o755)
  return path
}

function aSkill(name: string, body = '') {
  return { name, path: join('/skills', name), body }
}

describe('CodexRunner — skills reach the CLI, which has no mechanism for them', () => {
  async function skillOnDisk(name: string, body: string): Promise<string> {
    const folder = join(dir, 'skills', name)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), body, 'utf8')
    return folder
  }

  test('inlines the SKILL.md into the prompt it hands codex exec', async () => {
    const path = await skillOnDisk('repro-harness', '# Repro Harness\n\nWrite the failing test.')
    const cli = await argvEchoCli()
    const runner = new CodexRunner()
    ;(runner as unknown as { binary: string }).binary = cli

    const events = await collect(
      runner.run('Fix the leak.', options({ skills: [{ name: 'repro-harness', path }] })),
    )
    const argv = events.filter((e) => e.kind === 'text').map((e) => e.delta).join('\n')

    expect(argv).toContain('Write the failing test.')
  })

  test('takes the turn anyway when the SKILL.md has been deleted underneath it', async () => {
    const cli = await argvEchoCli()
    const runner = new CodexRunner()
    ;(runner as unknown as { binary: string }).binary = cli

    const events = await collect(
      runner.run(
        'Fix the leak.',
        options({ skills: [{ name: 'gone', path: join(dir, 'nowhere') }] }),
      ),
    )

    expect(events.some((e) => e.kind === 'error')).toBe(false)
  })
})

describe('claudeSkillOptions — what makes a skill invocable', () => {
  test('registers the library as a plugin, since settingSources is empty', () => {
    // additionalDirectories alone only grants read access. Without a plugin
    // nothing is discovered, and an enabled skill is a folder the agent can
    // read rather than one it can invoke.
    const options = claudeSkillOptions([aSkill('repro-harness')])

    expect(options.plugins).toEqual([
      { type: 'local', path: rosterHome(), skipMcpDiscovery: true },
    ])
  })

  test('does not let the manifest add MCP servers, which Roster owns', () => {
    expect(claudeSkillOptions([aSkill('a')]).plugins?.[0]?.skipMcpDiscovery).toBe(true)
  })

  test('enables exactly the skills the agent has, so the rest stay hidden', () => {
    const options = claudeSkillOptions([aSkill('repro-harness'), aSkill('pr-review')])

    expect(options.skills).toContain('repro-harness')
    expect(options.skills).toContain('pr-review')
    expect(options.skills).not.toContain('unused')
  })

  test('names each skill plugin-qualified as well as bare', () => {
    // The filter matches a bare name or `plugin:skill`, and which one a
    // plugin's skills answer to is not something Roster should bet a silent
    // failure on. Listing both costs nothing: unmatched names are ignored.
    const options = claudeSkillOptions([aSkill('repro-harness')])

    expect(options.skills).toContain(`${ROSTER_PLUGIN_NAME}:repro-harness`)
  })

  test('still grants read access, so a linked skill’s own files resolve', () => {
    const options = claudeSkillOptions([aSkill('repro-harness')])

    expect(options.additionalDirectories).toEqual([join('/skills', 'repro-harness')])
  })

  test('an agent with no skills is given no plugin and no filter', () => {
    // An empty `skills` array would mean "enable none", which is right — but
    // loading a plugin to then filter it to nothing is work for no reason.
    expect(claudeSkillOptions([])).toEqual({})
  })
})

describe('withAdditionalRoots — the project’s other repositories', () => {
  test('grants them to an agent that has no skills at all', () => {
    // The trap this exists for: claudeSkillOptions answers {} for an agent
    // with no skills, which is most of them. Folding the roots in there
    // would grant nothing while still reading correctly in the brief.
    expect(withAdditionalRoots(claudeSkillOptions([]), ['/work/web'])).toEqual({
      additionalDirectories: ['/work/web'],
    })
  })

  test('keeps the skill directories it was already granting', () => {
    const skills = [{ name: 'repro', path: '/skills/repro' }]

    const options = withAdditionalRoots(claudeSkillOptions(skills), ['/work/web'])

    expect(options.additionalDirectories).toEqual(['/skills/repro', '/work/web'])
  })

  test('changes nothing when the project names no other repository', () => {
    const options = claudeSkillOptions([])

    expect(withAdditionalRoots(options, [])).toBe(options)
    expect(withAdditionalRoots(options, undefined)).toBe(options)
  })
})

describe('CustomRunner — argument templating', () => {
  test('substitutes the prompt into the declared template', async () => {
    const cli = await argvEchoCli()
    const runner = new CustomRunner('mine', { command: cli, args: ['--ask', '{prompt}'] }, 'codex')

    const events = await collect(runner.run('find the leak', options()))

    expect(events.filter((e) => e.kind === 'text').map((e) => e.delta)).toEqual([
      '--ask',
      'find the leak',
    ])
  })

  test('substitutes model, cwd, and system prompt', async () => {
    const cli = await argvEchoCli()
    const runner = new CustomRunner(
      'mine',
      { command: cli, args: ['{model}', '{cwd}', '{system}', '{prompt}'] },
      'codex',
    )

    const events = await collect(
      runner.run('go', options({ systemPrompt: 'house rules' })),
    )

    const texts = events.filter((e) => e.kind === 'text').map((e) => e.delta)
    expect(texts).toEqual(['my-model', dir, 'house rules', 'go'])
  })

  test('appends the prompt when the template does not place it', async () => {
    // A bare command like `mytool --json` should still receive the prompt.
    const cli = await argvEchoCli()
    const runner = new CustomRunner('mine', { command: cli, args: ['--json'] }, 'codex')

    const events = await collect(runner.run('go', options()))

    expect(events.filter((e) => e.kind === 'text').map((e) => e.delta)).toEqual(['--json', 'go'])
  })

  test('offers no model catalogue, since a user CLI has none to read', async () => {
    const runner = new CustomRunner('mine', { command: 'x', args: [] })
    expect(await runner.models()).toEqual([])
  })

  test('reports a missing binary rather than claiming it is ready', async () => {
    const runner = new CustomRunner('nope-not-real', { command: 'nope-not-real', args: [] })
    const status = await runner.detect()

    expect(status.ready).toBe(false)
    expect(status.provider).toBe('Custom')
  })

  test('answering an approval is a no-op, since a user CLI has no callback', () => {
    const runner = new CustomRunner('mine', { command: 'x', args: [] })
    expect(() => runner.respondToApproval('a', { approved: true })).not.toThrow()
  })
})

describe('CodexRunner', () => {
  test('passes least-privilege Git permissions and the working directory to an initial turn', async () => {
    const cli = await argvEchoCli()
    await mkdir(join(dir, '.git'))
    const runner = new CodexRunner()
    ;(runner as unknown as { binary: string }).binary = cli

    const events = await collect(runner.run('go', options()))

    expect(events.filter((event) => event.kind === 'text').map((event) => event.delta)).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--strict-config',
      '--config',
      'default_permissions="roster-worktree"',
      '--config',
      'permissions.roster-worktree.extends=":workspace"',
      '--config',
      'permissions.roster-worktree.network.enabled=true',
      '--config',
      `permissions.roster-worktree.filesystem={${[
        join(dir, '.git'),
        worktreesDir(),
      ].map((path) => `${JSON.stringify(path)}="write"`)}}`,
      '-C',
      dir,
      '--model',
      'my-model',
      'go',
    ])
  })

  test('uses only resume-supported options for a follow-up turn', async () => {
    const cli = await argvEchoCli()
    await mkdir(join(dir, '.git'))
    const runner = new CodexRunner()
    ;(runner as unknown as { binary: string }).binary = cli

    const events = await collect(runner.run('go again', options({ resumeFrom: 'thread-1' })))

    expect(events.filter((event) => event.kind === 'text').map((event) => event.delta)).toEqual([
      'exec',
      'resume',
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      '--strict-config',
      '--config',
      'default_permissions="roster-worktree"',
      '--config',
      'permissions.roster-worktree.extends=":workspace"',
      '--config',
      'permissions.roster-worktree.network.enabled=true',
      '--config',
      `permissions.roster-worktree.filesystem={${[
        join(dir, '.git'),
        worktreesDir(),
      ].map((path) => `${JSON.stringify(path)}="write"`)}}`,
      '--model',
      'my-model',
      'thread-1',
      'go again',
    ])
  })

  test('allows both worktree-specific and common Git metadata', async () => {
    const checkout = join(dir, 'checkout')
    const common = join(dir, 'main', '.git')
    const gitDir = join(common, 'worktrees', 'checkout')
    await mkdir(checkout)
    await mkdir(gitDir, { recursive: true })
    await writeFile(join(checkout, '.git'), `gitdir: ${gitDir}\n`, 'utf8')
    await writeFile(join(gitDir, 'commondir'), '../..\n', 'utf8')

    expect(codexPermissionOverrides(checkout, join(dir, 'Roster Worktrees'))).toEqual([
      'default_permissions="roster-worktree"',
      'permissions.roster-worktree.extends=":workspace"',
      'permissions.roster-worktree.network.enabled=true',
      `permissions.roster-worktree.filesystem={${[
        gitDir,
        common,
        join(dir, 'Roster Worktrees'),
      ].map((path) => `${JSON.stringify(path)}="write"`)}}`,
    ])
  })

  test('quotes permission paths as TOML keys', async () => {
    const checkout = join(dir, 'a "quoted" checkout')
    const gitDir = join(checkout, '.git')
    await mkdir(gitDir, { recursive: true })
    const destination = join(dir, 'slash\\and "quote"')

    const overrides = codexPermissionOverrides(checkout, destination)

    expect(overrides).toContain(
      `permissions.roster-worktree.filesystem={${[gitDir, destination].map(
        (path) => `${JSON.stringify(path)}="write"`,
      )}}`,
    )
    expect(
      overrides.some((override) =>
        override.startsWith('permissions.roster-worktree.filesystem."'),
      ),
    ).toBe(false)
  })

  test('falls back to a known model list when the cache is unreadable', async () => {
    const runner = new CodexRunner()
    const models = await runner.models(join(dir, 'missing-models-cache.json'))

    expect(models.length).toBeGreaterThan(0)
    expect(models.map((model) => model.id)).toContain('gpt-6-astra')
    // Codex publishes no prices, so the column stays empty rather than invented.
    expect(models.every((m) => m.price === '')).toBe(true)
  })

  test('keeps current cache models first while filling a stale cache with known choices', async () => {
    const cache = join(dir, 'stale-models-cache.json')
    await writeFile(
      cache,
      JSON.stringify({ models: [{ slug: 'gpt-6.1-sol' }, { slug: 'gpt-5.6-terra' }] }),
      'utf8',
    )

    const ids = (await new CodexRunner().models(cache)).map((model) => model.id)

    expect(ids.slice(0, 2)).toEqual(['gpt-6.1-sol', 'gpt-5.6-terra'])
    expect(ids).toContain('gpt-6-astra')
    expect(ids.filter((id) => id === 'gpt-5.6-terra')).toHaveLength(1)
  })

  test('never offers the internal review model as a session model', async () => {
    const runner = new CodexRunner()
    const models = await runner.models()

    expect(models.map((m) => m.id)).not.toContain('codex-auto-review')
  })

  test('answering an approval is a no-op, since Codex gates via its sandbox', () => {
    const runner = new CodexRunner()
    expect(() => runner.respondToApproval()).not.toThrow()
  })
})

describe('ClaudeRunner', () => {
  /** A catalogue the CLI really wrote; see tests/main/claudeCatalog.test.ts. */
  const CATALOGUE = join(import.meta.dirname, 'fixtures/claude')

  /** Pointed at a directory that does not exist, so the fallback is forced. */
  const noCatalogue = () => join(dir, 'nowhere')

  test('offers what the user’s own CLI offers, not a table someone has to edit', async () => {
    const ids = (await new ClaudeRunner().models(CATALOGUE)).map((model) => model.id)

    expect(ids).toEqual([
      'claude-opus-5',
      'claude-fable-5-1',
      'claude-sonnet-5',
      'claude-haiku-4-5',
    ])
  })

  test('keeps Roster’s price for a model the catalogue names', async () => {
    // The catalogue carries no prices, so a dynamic list would lose them.
    const models = await new ClaudeRunner().models(CATALOGUE)

    expect(models.find((model) => model.id === 'claude-opus-5')?.price).toBe('$5 / $25')
  })

  test('leaves the price empty for a model it has no figure for', async () => {
    await writeFile(
      join(dir, 'later-cc.json'),
      JSON.stringify({ catalog: { surface: 'cc', config: { models: [{ id: 'claude-opus-6' }] } } }),
      'utf8',
    )

    expect(await new ClaudeRunner().models(dir)).toEqual([{ id: 'claude-opus-6', price: '' }])
  })

  test('falls back to the built-in list when there is no catalogue to read', async () => {
    const ids = (await new ClaudeRunner().models(noCatalogue())).map((model) => model.id)

    expect(ids).toContain('claude-fable-5-1')
    expect(ids).toContain('claude-opus-5')
  })

  test('sizes every model it offers, so no picker entry draws a blank bar', async () => {
    // The tables are edited separately and only this ties them together: a
    // model offered but missing from CONTEXT_WINDOWS reports null, and the
    // session loses its context bar with nothing to explain why. The
    // catalogue is here too because it dates Haiku's slug — an id trimmed
    // wrongly misses the window table exactly this silently.
    const runner = new ClaudeRunner()
    const offered = [
      ...(await runner.models(CATALOGUE)),
      ...(await runner.models(noCatalogue())),
    ]

    for (const model of offered) {
      expect(contextWindowFor(model.id), model.id).not.toBeNull()
    }
  })

  test('prices every model in the built-in list, unlike Codex', async () => {
    for (const model of await new ClaudeRunner().models(noCatalogue())) {
      expect(model.price, model.id).not.toBe('')
    }
  })
})

describe('registry', () => {
  test('resolves each agent to the harness it names', () => {
    expect(getRunner('pi')?.id).toBe('pi')
    expect(getRunner('claude')?.id).toBe('claude')
    expect(getRunner('codex')?.id).toBe('codex')
  })

  test('resolves an unknown harness to nothing rather than a silent fallback', () => {
    expect(getRunner('ghost')).toBeNull()
  })

  test('recognises the three offered harnesses as builtin', () => {
    expect(isBuiltinRunner('pi')).toBe(true)
    expect(isBuiltinRunner('claude')).toBe(true)
    expect(isBuiltinRunner('codex')).toBe(true)
    expect(isBuiltinRunner('my-cli')).toBe(false)
  })

  test('registers no custom runners', () => {
    registerCustomRunners([
      {
        id: 'a',
        name: 'Custom Agent',
        runner: 'my-cli',
        model: 'm',
        cwd: '/tmp',
        cwdLabel: '/tmp',
        systemPrompt: '',
        skills: [],
        mcpServers: [],
        hidden: false,
        custom: { command: 'my-cli', args: ['--json'] },
        status: 'idle',
      },
    ])
    expect(getRunner('my-cli')).toBeNull()
    expect(allRunners().map((runner) => runner.id)).toEqual(['pi', 'claude', 'codex'])
  })
})

describe('describeCommand', () => {
  test('names the shell command when there is one', () => {
    expect(describeCommand('Bash', { command: 'git push --force' })).toBe('git push --force')
  })

  test('names the file for a write', () => {
    expect(describeCommand('Write', { file_path: '/work/api/pool.ts' })).toBe('/work/api/pool.ts')
  })

  test('falls back to the tool name when nothing stands out', () => {
    expect(describeCommand('WebSearch', { detail: 42 })).toBe('WebSearch')
  })

  test('names the plan being approved, not the tool that presents it', () => {
    expect(describeCommand('ExitPlanMode', { plan: '## Fix the leak\n\nsteps' })).toBe(
      '## Fix the leak',
    )
  })

  test('names what a question tool is asking, since it has no command', () => {
    // "AskUserQuestion" on the banner says nothing about what is being asked.
    const input = { questions: [{ question: 'Which cache backend?', options: [] }] }

    expect(describeCommand('AskUserQuestion', input)).toBe('Which cache backend?')
  })

  test('ignores an empty field rather than showing a blank banner', () => {
    expect(describeCommand('Bash', { command: '' })).toBe('Bash')
  })
})

describe('answering a question through the approval gate', () => {
  const QUESTIONS = [
    {
      question: 'Which cache backend?',
      header: 'Cache',
      multiSelect: false,
      options: [{ label: 'Redis', description: 'Distributed' }, { label: 'None', description: '' }],
    },
  ]

  /** requestApproval is private; the gate is what this suite is about. */
  function gateOf(runner: ClaudeRunner) {
    return (
      runner as unknown as {
        requestApproval(
          toolName: string,
          input: Record<string, unknown>,
        ): Promise<Record<string, unknown>>
      }
    ).requestApproval.bind(runner)
  }

  function raise(input: Record<string, unknown>, toolName = 'AskUserQuestion') {
    const runner = new ClaudeRunner()
    const raised: { id: string; questions?: unknown }[] = []
    runner.onApprovalNeeded = (event) => raised.push(event)

    const settled = gateOf(runner)(toolName, input)
    return { runner, raised, settled }
  }

  test('the approval carries the questions, so the UI can draw them', () => {
    const { raised } = raise({ questions: QUESTIONS })

    expect(raised[0]?.questions).toEqual(QUESTIONS)
  })

  test('an ordinary tool raises an approval with no questions on it', () => {
    const { raised } = raise({ command: 'git push' }, 'Bash')

    expect(raised[0]).not.toHaveProperty('questions')
  })

  test('answers reach the tool as its own input, not as a denial', async () => {
    const { runner, raised, settled } = raise({ questions: QUESTIONS })

    runner.respondToApproval(raised[0]!.id, {
      approved: true,
      answers: { 'Which cache backend?': 'Redis' },
    })

    // The tool reads its answers back out of the input it was called with, so
    // allowing the call and answering the question are one act.
    expect(await settled).toEqual({
      behavior: 'allow',
      updatedInput: { questions: QUESTIONS, answers: { 'Which cache backend?': 'Redis' } },
    })
  })

  test('skipping allows the call untouched, so the tool says nobody answered', async () => {
    const { runner, raised, settled } = raise({ questions: QUESTIONS })

    runner.respondToApproval(raised[0]!.id, { approved: true, answers: {} })

    // Not a denial: "the user did not answer" is truer than an error.
    expect(await settled).toEqual({ behavior: 'allow', updatedInput: { questions: QUESTIONS } })
  })

  test('an ordinary approval is unchanged by all this', async () => {
    const { runner, raised, settled } = raise({ command: 'git push' }, 'Bash')

    runner.respondToApproval(raised[0]!.id, { approved: true })

    expect(await settled).toEqual({
      behavior: 'allow',
      updatedInput: { command: 'git push' },
    })
  })

  test('a denial still denies, and says why', async () => {
    const { runner, raised, settled } = raise({ questions: QUESTIONS })

    runner.respondToApproval(raised[0]!.id, { approved: false, reason: 'no thanks' })

    expect(await settled).toEqual({ behavior: 'deny', message: 'no thanks' })
  })
})

describe('in-process tool allowlists', () => {
  // A tool that is registered but not allowlisted does not fail loudly — it
  // silently blocks on the approval gate, which is how the task tools shipped
  // unusable the first time. Both servers get the same check.

  test('the handoff server registers exactly the tools it allowlists', async () => {
    const { ROSTER_TOOL_NAMES, createRosterMcpServer } = await import('@main/runners/handoffTool')

    const server = (await createRosterMcpServer(
      {
        listAgents: () => [],
        openSession: () => ({ sessionId: 's', label: 'l', started: true }),
        closeSession: async () => false,
        renameSession: () => null,
        messageSession: () => ({ ok: false as const, reason: 'unused' }),
        requestUserDecision: async () => ({ approved: false, answers: {} }),
      },
      'me',
    )) as { instance?: { _registeredTools?: Record<string, unknown> } }

    const registered = Object.keys(server.instance?._registeredTools ?? {})
    expect(registered).toHaveLength(ROSTER_TOOL_NAMES.length)
    for (const name of registered) {
      expect(ROSTER_TOOL_NAMES).toContain(`mcp__roster__${name}`)
    }
  })

  test('the task server registers exactly the tools it allowlists', async () => {
    const { TASK_TOOL_NAMES, createTasksMcpServer } = await import('@main/runners/taskTools')

    const server = (await createTasksMcpServer(
      {
        list: () => [],
        find: () => null,
        comments: () => [],
        projectName: () => null,
        isArchivedProject: () => false,
        agentName: () => null,
        sessionProjectId: null,
        linkCaller: () => ({ ok: false as const, reason: 'unused' }),
        unlinkCaller: () => null,
        linkedSessions: () => [],
        create: () => ({}) as never,
        update: () => ({}) as never,
        comment: () => {},
      },
      'me',
    )) as { instance?: { _registeredTools?: Record<string, unknown> } }

    const registered = Object.keys(server.instance?._registeredTools ?? {})
    expect(registered).toHaveLength(TASK_TOOL_NAMES.length)
    for (const name of registered) {
      expect(TASK_TOOL_NAMES).toContain(`mcp__tasks__${name}`)
    }
  })

  test('the runner allowlists every tool from both servers', async () => {
    const { ROSTER_TOOL_NAMES } = await import('@main/runners/handoffTool')
    const { TASK_TOOL_NAMES } = await import('@main/runners/taskTools')

    // Namespaces must not collide: an agent with both enabled sees one flat
    // tool list, and a duplicate name there is ambiguous.
    const all = [...ROSTER_TOOL_NAMES, ...TASK_TOOL_NAMES]
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('shouldAutoApprove', () => {
  const bash = { command: 'rm -rf build' }

  test('allows an ordinary tool call when the agent opted in', () => {
    expect(shouldAutoApprove('Bash', bash, true)).toBe(true)
    expect(shouldAutoApprove('mcp__github__create_issue', {}, true)).toBe(true)
  })

  test('still asks for an ordinary tool call when the agent did not opt in', () => {
    expect(shouldAutoApprove('Bash', bash, false)).toBe(false)
  })

  test('keeps asking the user a question, even when auto approve is on', () => {
    const asked = { questions: [{ question: 'Which branch?', options: [] }] }
    expect(shouldAutoApprove('AskUserQuestion', asked, true)).toBe(false)
  })

  test('keeps asking when a question is malformed rather than letting it through blank', () => {
    const malformed = { questions: [{ question: 'Which branch?' }] }
    expect(shouldAutoApprove('SomeTool', malformed, true)).toBe(false)
  })

  test('keeps asking for plan review, even when auto approve is on', () => {
    expect(shouldAutoApprove('ExitPlanMode', { plan: '# Plan' }, true)).toBe(false)
  })

  test('allows shell commands without asking when only allow shell is on', () => {
    expect(shouldAutoApprove('Bash', bash, false, true)).toBe(true)
  })

  test('keeps asking for other tools when only allow shell is on', () => {
    expect(shouldAutoApprove('Write', { file_path: 'a.ts' }, false, true)).toBe(false)
    expect(shouldAutoApprove('Edit', { file_path: 'a.ts' }, false, true)).toBe(false)
    expect(shouldAutoApprove('mcp__github__create_issue', {}, false, true)).toBe(false)
  })

  test('allow shell still keeps asking the user a question', () => {
    const asked = { questions: [{ question: 'Which branch?', options: [] }] }
    expect(shouldAutoApprove('Bash', asked, false, true)).toBe(false)
  })

  test('auto approve and allow shell together allow everything but questions and plans', () => {
    expect(shouldAutoApprove('Write', { file_path: 'a.ts' }, true, true)).toBe(true)
    expect(shouldAutoApprove('ExitPlanMode', { plan: '# Plan' }, true, true)).toBe(false)
  })
})
