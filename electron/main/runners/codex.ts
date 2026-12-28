import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelInfo, RunnerStatus } from '../../../shared/types'
import { detectAllRunners } from '../auth/probes'
import { planInstruction } from '../sessions/planPrompt'
import { gitMetadata } from '../core/sessions/repo'
import { worktreesDir } from '../core/store/paths'
import { normalizeCodexMessage } from './normalizeCodex'
import { streamJsonLines } from './subprocess'
import type {
  ApprovalDecision,
  EnabledSkill,
  Runner,
  RunnerEvent,
  StartOptions,
} from './types'

/**
 * Fallback list, used only when the CLI's own cache cannot be read. Codex
 * publishes no prices, so the price column stays empty rather than invented.
 */
const FALLBACK_MODELS: ModelInfo[] = [
  { id: 'gpt-6-astra', price: '' },
  { id: 'gpt-5.6-terra', price: '' },
  { id: 'gpt-5.6-luna', price: '' },
  { id: 'gpt-5.5', price: '' },
  { id: 'gpt-5.4-mini', price: '' },
]

/** Models Codex will not accept as a session model. */
const EXCLUDED_SLUGS = new Set(['codex-auto-review'])

/**
 * Backs an agent with Codex CLI, running on whatever account the user has
 * already logged in with.
 *
 * Codex enforces permissions through its own sandbox rather than a callback.
 * Roster extends Codex's workspace profile with the two narrow exceptions Git
 * needs to manage worktrees: the repository metadata and Roster's worktree
 * directory. Roster's approval banner is not wired to this runner; see
 * respondToApproval.
 */
export class CodexRunner implements Runner {
  readonly id = 'codex'

  async detect(): Promise<RunnerStatus> {
    const statuses = await detectAllRunners()
    return (
      statuses.get('codex') ?? {
        id: 'codex',
        provider: 'OpenAI',
        installed: false,
        ready: false,
        auth: 'none',
        detail: 'codex is not installed',
      }
    )
  }

  /**
   * Read from the CLI's own model cache, so the list is whatever the user's
   * Codex actually offers rather than a table Roster has to keep current.
   */
  async models(cachePath = join(homedir(), '.codex', 'models_cache.json')): Promise<ModelInfo[]> {
    try {
      const raw = await readFile(cachePath, 'utf8')
      const parsed = JSON.parse(raw) as { models?: { slug?: unknown }[] }

      const models = (parsed.models ?? [])
        .map((entry) => entry.slug)
        .filter((slug): slug is string => typeof slug === 'string' && !EXCLUDED_SLUGS.has(slug))
        .map((slug) => ({ id: slug, price: '' }))

      return mergeFallbackModels(models)
    } catch {
      return FALLBACK_MODELS
    }
  }

  /** Resolved once at detection; PATH is not reliable inside a launched app. */
  private binary = 'codex'

  async warmUp(): Promise<void> {
    const status = await this.detect()
    if (status.path) this.binary = status.path
  }

  async *run(prompt: string, options: StartOptions): AsyncIterable<RunnerEvent> {
    // Sandbox first, then servers: both are `--config`, and both are repeated
    // on a resume because `exec resume` is its own process and keeps neither.
    const permissions = [
      ...(options.planMode === true
        ? codexPlanPermissions()
        : codexPermissionOverrides(options.cwd)),
      ...codexMcpOverrides(options.mcpServers),
    ].flatMap((override) => ['--config', override])

    // `exec resume` has its own option set. Its working directory is inherited
    // from the stored session, so it rejects the base `exec` command's `-C`.
    // Config overrides are accepted by both commands and are repeated so a
    // resumed agent retains the same least-privilege Git access.
    const args =
      options.resumeFrom !== undefined && options.resumeFrom !== ''
        ? [
            'exec',
            'resume',
            '--json',
            '--skip-git-repo-check',
            '--ignore-user-config',
            '--strict-config',
            ...permissions,
            '--model',
            options.model,
            options.resumeFrom,
          ]
        : [
            'exec',
            '--json',
            '--skip-git-repo-check',
            '--ignore-user-config',
            '--strict-config',
            ...permissions,
            '-C',
            options.cwd,
            '--model',
            options.model,
          ]

    // Plan mode has no Codex equivalent, so the instruction that would come
    // from the SDK has to travel in the system prompt instead.
    const systemPrompt =
      options.planMode === true
        ? [options.systemPrompt.trim(), planInstruction()].filter((part) => part !== '').join('\n\n')
        : options.systemPrompt

    args.push(composePrompt(prompt, systemPrompt, await readSkills(options.skills)))

    yield* streamJsonLines(
      { command: this.binary, args, cwd: options.cwd, signal: options.signal },
      normalizeCodexMessage,
    )
  }

  respondToApproval(): void {
    // Codex gates through its sandbox policy, not a callback, so there is
    // nothing for Roster to release. Left explicit rather than silently
    // absent so the asymmetry with the Claude runner is visible.
  }
}

/**
 * The CLI cache is the current, account-specific catalogue. It can lag a CLI
 * update though, so retain Roster's offline choices without displacing the
 * cache's ordering or duplicating a slug it already supplies.
 */
function mergeFallbackModels(models: ModelInfo[]): ModelInfo[] {
  const seen = new Set(models.map((model) => model.id))
  return [...models, ...FALLBACK_MODELS.filter((model) => !seen.has(model.id))]
}

const WORKTREE_PERMISSION_PROFILE = 'roster-worktree'
const PLAN_PERMISSION_PROFILE = 'roster-plan'

/**
 * The sandbox for a planning turn: read everything, write nothing.
 *
 * Plan mode means research and propose only. Claude enforces that inside the
 * SDK, which refuses every edit for the whole turn; Codex enforces through
 * its sandbox, so the equivalent is a profile with no writable path.
 *
 * Network stays on for the same reason the worktree profile turns it on:
 * research is the turn that most needs to reach the internet, and a
 * read-only profile that also cut the network would make plan mode useless
 * rather than safe.
 */
export function codexPlanPermissions(): string[] {
  return [
    `default_permissions=${tomlString(PLAN_PERMISSION_PROFILE)}`,
    `permissions.${PLAN_PERMISSION_PROFILE}.extends=${tomlString(':read-only')}`,
    `permissions.${PLAN_PERMISSION_PROFILE}.network.enabled=true`,
  ]
}

/**
 * Build command-line TOML overrides for the smallest useful Codex sandbox.
 *
 * `:workspace` keeps Codex's normal protections, including read-only `.git`
 * and `.codex` directories. The exact Git directories are then made writable,
 * along with only the directory where Roster tells agents to create worktrees.
 * Network access lets commands resolve DNS and reach the internet while the
 * filesystem remains constrained by the profile.
 */
export function codexPermissionOverrides(
  cwd: string,
  worktreeRoot = worktreesDir(),
): string[] {
  const metadata = gitMetadata(cwd)
  const writablePaths = metadata
    ? [...new Set([metadata.gitDir, metadata.commonDir, worktreeRoot])]
    : [worktreeRoot]

  return [
    `default_permissions=${tomlString(WORKTREE_PERMISSION_PROFILE)}`,
    `permissions.${WORKTREE_PERMISSION_PROFILE}.extends=${tomlString(':workspace')}`,
    `permissions.${WORKTREE_PERMISSION_PROFILE}.network.enabled=true`,
    `permissions.${WORKTREE_PERMISSION_PROFILE}.filesystem={${writablePaths
      .map((path) => `${tomlString(path)}="write"`)
      .join(',')}}`,
  ]
}

/** JSON string syntax is also valid TOML basic-string syntax. */
function tomlString(value: string): string {
  return JSON.stringify(value)
}

/**
 * Build the command-line TOML overrides that register an agent's MCP servers.
 *
 * Codex reads servers from `~/.codex/config.toml`, which Roster deliberately
 * ignores — the agent's own `mcp_servers` is what decides this, not whatever
 * the user has configured for their own Codex. So each one is passed as a
 * config override instead, under the same `mcp_servers.<name>` keys that
 * `codex mcp add` writes into that file.
 *
 * This is also how a Codex agent reaches Roster's own tools: the session
 * manager puts the bridge in this map like any other stdio server. See
 * mcpBridge.ts for why that indirection exists.
 */
export function codexMcpOverrides(servers: StartOptions['mcpServers']): string[] {
  return Object.entries(servers).flatMap(([name, spec]) => {
    // The name becomes a dotted path in a `--config` argument, so a name with
    // a dot or a quote in it would nest the server somewhere it was never
    // meant to go. Names come from mcp.json, which the user writes by hand.
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      process.stderr.write(
        `[mcp] "${name}" is not a name Codex can be given; rename it in mcp.json\n`,
      )
      return []
    }

    const key = `mcp_servers.${name}`
    const entries = Object.entries(spec.env)

    return [
      `${key}.command=${tomlString(spec.command)}`,
      ...(spec.args.length > 0
        ? [`${key}.args=[${spec.args.map(tomlString).join(',')}]`]
        : []),
      ...(entries.length > 0
        ? [
            `${key}.env={${entries
              .map(([variable, value]) => `${tomlString(variable)}=${tomlString(value)}`)
              .join(',')}}`,
          ]
        : []),
    ]
  })
}

/**
 * Codex has no system-prompt flag on `exec`, so an agent's house rules are
 * prepended to the prompt itself.
 */
/**
 * Reads each enabled skill's SKILL.md.
 *
 * Here rather than in the session manager because Codex is the only runner
 * that needs the text: Claude loads a skill itself, and making every turn read
 * files for it would be work thrown away.
 *
 * A skill whose file has gone missing comes back empty rather than throwing.
 * The agent named it, and losing the turn over a deleted file is worse than
 * taking it with one skill listed but not inlined.
 */
async function readSkills(skills: readonly EnabledSkill[]): Promise<SkillDoc[]> {
  return Promise.all(
    skills.map(async (skill) => ({
      name: skill.name,
      body: await readFile(join(skill.path, 'SKILL.md'), 'utf8').catch(() => ''),
    })),
  )
}

/**
 * How much of the prompt the skills may take.
 *
 * Every turn pays this, so it is a cost rather than a ceiling to fill — the
 * same reasoning as PROJECT_BRIEF_BUDGET, and a similar size. Roughly a
 * thousand tokens: enough for two or three real skills, small against a
 * context window.
 */
export const SKILL_BUDGET = 4000

/** Says what the block is, so it does not read as the user having typed it. */
const SKILLS_PREAMBLE =
  'Skills available to you, provided by Roster. Each is a procedure to follow ' +
  'when it applies. Not written by the user.'

export interface SkillDoc {
  name: string
  /** The SKILL.md, or empty when it could not be read. */
  body: string
}

export function composePrompt(
  prompt: string,
  systemPrompt: string,
  skills: readonly SkillDoc[] = [],
): string {
  const parts = [systemPrompt.trim(), skillsSection(skills), prompt].filter(
    (part) => part !== '',
  )

  return parts.join('\n\n---\n\n')
}

/**
 * The enabled skills, inlined.
 *
 * Codex has no skill mechanism of its own — `codex exec` takes a prompt and
 * nothing else — so a skill reaches it as text or not at all. Roster used to
 * drop them silently, which left a Codex agent advertising skills it could
 * not follow.
 *
 * Spent in order and by whole skills. Truncating one mid-way would cut the
 * steps the model was meant to follow while leaving the title that promises
 * them, so a skill that does not fit is named instead: the agent can still
 * read it from disk, and knows it is there.
 */
function skillsSection(skills: readonly SkillDoc[]): string {
  if (skills.length === 0) return ''

  const inlined: string[] = []
  const namedOnly: string[] = []
  let spent = 0

  for (const skill of skills) {
    const body = skill.body.trim()

    if (body === '' || spent + body.length > SKILL_BUDGET) {
      namedOnly.push(skill.name)
      continue
    }

    inlined.push(`## ${skill.name}\n\n${body}`)
    spent += body.length
  }

  const tail =
    namedOnly.length > 0
      ? [`Also enabled, and readable on disk: ${namedOnly.join(', ')}.`]
      : []

  return [SKILLS_PREAMBLE, ...inlined, ...tail].join('\n\n')
}
