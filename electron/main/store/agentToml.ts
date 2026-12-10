import { homedir } from 'node:os'
import { parse, stringify } from 'smol-toml'
import { BUILTIN_RUNNERS, type CustomRunnerSpec } from '../../../shared/types'

/**
 * An agent.toml is hand-editable, so it is untrusted input: every field is
 * validated at this boundary and failures name the agent and the field.
 */
export class AgentConfigError extends Error {
  constructor(
    readonly agentId: string,
    message: string,
  ) {
    super(`agent.toml for "${agentId}": ${message}`)
    this.name = 'AgentConfigError'
  }
}

/** The persisted shape. Runtime status is derived elsewhere, never stored. */
export interface AgentConfig {
  id: string
  name: string
  runner: string
  model: string
  cwd: string
  systemPrompt: string
  skills: string[]
  mcpServers: string[]
  /** Kept off the sidebar and the agent grid. Everything else still sees it. */
  hidden: boolean
  /**
   * Run tools without the approval banner. On unless the file says otherwise, and
   * questions to the user and plan review still ask, whatever this is set to.
   */
  autoApprove: boolean
  /**
   * Run shell commands without the approval banner, and nothing else. Off
   * unless the file says so.
   */
  allowShell: boolean
  /**
   * Run MCP tools without the approval banner, and built-in tools still ask.
   * Off unless the file says so.
   */
  allowMcp: boolean
  /**
   * The project new sessions on this agent are filed under, unless the caller
   * names one. Null when the agent has no default.
   */
  defaultProjectId: string | null
  custom?: CustomRunnerSpec
}

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return `${homedir()}/${path.slice(2)}`
  return path
}

export function collapseHome(path: string): string {
  const home = homedir()
  if (path === home) return '~'
  if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`
  return path
}

function requireString(agentId: string, table: Record<string, unknown>, key: string): string {
  const value = table[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AgentConfigError(agentId, `missing required string field "${key}"`)
  }
  return value
}

/**
 * A key that must be present but may be blank. Used for `model`, where a blank
 * value is a real choice: the runner's own default. A missing key is still an
 * error, so a hand-edited file that lost the line is caught.
 */
function requiredPresentString(agentId: string, table: Record<string, unknown>, key: string): string {
  const value = table[key]
  if (typeof value !== 'string') {
    throw new AgentConfigError(agentId, `missing required string field "${key}"`)
  }
  return value
}

function optionalStringList(
  agentId: string,
  table: Record<string, unknown>,
  key: string,
): string[] {
  const value = table[key]
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new AgentConfigError(agentId, `"${key}" must be an array of strings`)
  }
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new AgentConfigError(agentId, `"${key}" contains a non-string entry`)
    }
  }
  return value as string[]
}

/** Absent, or an empty string a person cleared by hand, both read as unset. */
function optionalString(
  agentId: string,
  table: Record<string, unknown>,
  key: string,
): string | null {
  const value = table[key]
  if (value === undefined) return null
  if (typeof value !== 'string') {
    throw new AgentConfigError(agentId, `"${key}" must be a string`)
  }
  // Trimmed, not merely tested for blankness: this file is edited by hand,
  // and a value padded with spaces is a project id that matches nothing. A
  // default that resolves to no project is ignored in silence, so the stray
  // whitespace would cost the user a setting with nothing to show why.
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function optionalBoolean(
  agentId: string,
  table: Record<string, unknown>,
  key: string,
  fallback = false,
): boolean {
  const value = table[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') {
    throw new AgentConfigError(agentId, `"${key}" must be true or false`)
  }
  return value
}

function parseCustom(agentId: string, table: Record<string, unknown>): CustomRunnerSpec {
  const custom = table['custom']
  if (custom === null || typeof custom !== 'object' || Array.isArray(custom)) {
    throw new AgentConfigError(
      agentId,
      'a non-builtin runner requires a [custom] block with a command',
    )
  }
  const block = custom as Record<string, unknown>
  return {
    command: requireString(agentId, block, 'command'),
    args: optionalStringList(agentId, block, 'args'),
  }
}

export function parseAgentToml(agentId: string, source: string): AgentConfig {
  let table: Record<string, unknown>
  try {
    table = parse(source) as Record<string, unknown>
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new AgentConfigError(agentId, `could not be parsed — ${detail}`)
  }

  const runner = requireString(agentId, table, 'runner')
  const isBuiltin = (BUILTIN_RUNNERS as readonly string[]).includes(runner)

  const config: AgentConfig = {
    id: agentId,
    name: requireString(agentId, table, 'name'),
    runner,
    // Blank is allowed: it means "whatever the runner picks" (Pi's default).
    model: requiredPresentString(agentId, table, 'model'),
    cwd: expandHome(requireString(agentId, table, 'cwd')),
    systemPrompt: typeof table['system_prompt'] === 'string' ? table['system_prompt'] : '',
    skills: optionalStringList(agentId, table, 'skills'),
    mcpServers: optionalStringList(agentId, table, 'mcp_servers'),
    hidden: optionalBoolean(agentId, table, 'hidden'),
    autoApprove: optionalBoolean(agentId, table, 'auto_approve', true),
    allowShell: optionalBoolean(agentId, table, 'allow_shell'),
    allowMcp: optionalBoolean(agentId, table, 'allow_mcp'),
    defaultProjectId: optionalString(agentId, table, 'default_project'),
  }

  if (!isBuiltin) config.custom = parseCustom(agentId, table)
  return config
}

export function serializeAgentToml(config: AgentConfig): string {
  const table: Record<string, unknown> = {
    name: config.name,
    runner: config.runner,
    model: config.model,
    cwd: collapseHome(config.cwd),
    system_prompt: config.systemPrompt,
    skills: config.skills,
    mcp_servers: config.mcpServers,
    hidden: config.hidden,
    auto_approve: config.autoApprove,
    allow_shell: config.allowShell,
    allow_mcp: config.allowMcp,
  }
  // Omitted rather than written empty, so a file with no default says nothing
  // about one — which is also what clearing it has to leave behind.
  if (config.defaultProjectId !== null) table['default_project'] = config.defaultProjectId
  if (config.custom) {
    table['custom'] = { command: config.custom.command, args: config.custom.args }
  }
  return `${stringify(table)}\n`
}
