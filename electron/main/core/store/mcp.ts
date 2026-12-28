import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { McpServer } from '../../../../shared/types'
import { BUILTIN_MCP_SERVERS, isBuiltinMcpServer, NOTION_SERVER } from '../../../../shared/mcp'
import type { Disposable } from './agents'
import { mcpConfigPath } from './paths'

interface McpFile {
  servers: McpServer[]
}

/**
 * File-backed store over `~/roster/mcp.json`. Holds which servers exist and
 * how to launch them — nothing about which agents use them. That lives in each
 * agent's `mcp_servers`, so the two cannot disagree.
 */
export class McpStore {
  private servers: McpServer[] = []
  private watcher: FSWatcher | null = null
  private listeners = new Set<(servers: McpServer[]) => void>()

  async load(): Promise<void> {
    try {
      const raw = await readFile(mcpConfigPath(), 'utf8')
      const parsed = JSON.parse(raw) as Partial<McpFile>
      this.servers = Array.isArray(parsed.servers)
        ? parsed.servers.map(normalize).filter((server) => server.name !== NOTION_SERVER)
        : []
    } catch {
      // A missing or corrupt file means no servers configured, not a crash.
      this.servers = []
    }
  }

  /**
   * Every server an agent can be given, built-ins first.
   *
   * Roster's own in-process servers are listed here rather than beside them
   * so there is one list to enable from and one place enablement is read —
   * the file only ever holds the servers Roster has to launch.
   */
  findAll(): McpServer[] {
    return [...BUILTINS, MANAGED_NOTION, ...this.servers]
  }

  /** Adds a server from the registry. Installing an existing one is a no-op. */
  async install(name: string, command: string): Promise<McpServer[]> {
    // A built-in's name is taken: an mcp.json entry shadowing it would put
    // two different servers under one name in every agent's `mcp_servers`.
    if (isBuiltinMcpServer(name)) throw new Error(`"${name}" is built into Roster`)
    if (name === NOTION_SERVER) return this.findAll()
    if (this.servers.some((server) => server.name === name)) return this.findAll()

    this.servers = [...this.servers, { name, command, env: {} }]
    await this.persist()
    return this.findAll()
  }

  /**
   * Adds any of these servers that mcp.json does not have yet, leaving the
   * ones it has exactly as the user configured them. How an existing install
   * gains servers that a new one is seeded with. Returns the names it added.
   */
  async ensure(servers: readonly { name: string; command: string }[]): Promise<string[]> {
    const missing = servers.filter(
      (wanted) => !this.servers.some((server) => server.name === wanted.name),
    )
    if (missing.length === 0) return []

    this.servers = [
      ...this.servers,
      ...missing.map(({ name, command }) => ({ name, command, env: {} })),
    ]
    await this.persist()
    return missing.map((server) => server.name)
  }

  /**
   * Replaces a server's launch settings. Unknown names are rejected rather
   * than quietly created, so a rename cannot strand an agent's `mcp_servers`
   * pointing at nothing.
   */
  async save(name: string, command: string, env: Record<string, string>): Promise<McpServer[]> {
    if (isBuiltinMcpServer(name)) throw new Error(`"${name}" is built into Roster`)
    if (name === NOTION_SERVER) throw new Error('Notion is managed by Roster. Connect Notion instead.')
    if (!this.servers.some((server) => server.name === name)) {
      throw new Error(`unknown MCP server "${name}"`)
    }

    this.servers = this.servers.map((server) =>
      server.name === name ? { name, command, env: { ...env } } : server,
    )
    await this.persist()
    return this.findAll()
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(mcpConfigPath()), { recursive: true })
    const body = `${JSON.stringify({ servers: this.servers }, null, 2)}\n`
    await writeFile(mcpConfigPath(), body, 'utf8')
  }

  watch(onChange: (servers: McpServer[]) => void): Disposable {
    this.listeners.add(onChange)
    this.startWatching()
    return {
      dispose: () => {
        this.listeners.delete(onChange)
        if (this.listeners.size === 0) this.stopWatching()
      },
    }
  }

  private startWatching(): void {
    if (this.watcher) return
    let pending: NodeJS.Timeout | null = null

    try {
      this.watcher = watch(mcpConfigPath(), () => {
        if (pending) clearTimeout(pending)
        pending = setTimeout(() => {
          void this.load().then(() => {
            for (const listener of this.listeners) listener(this.findAll())
          })
        }, 80)
      })
    } catch {
      // Watching a file that does not exist yet is not fatal.
    }
  }

  private stopWatching(): void {
    this.watcher?.close()
    this.watcher = null
  }

  dispose(): void {
    this.listeners.clear()
    this.stopWatching()
  }
}

/**
 * Built-ins as the UI sees them: no command, no environment, nothing to
 * configure but which agents may use them.
 */
const BUILTINS: McpServer[] = BUILTIN_MCP_SERVERS.map((server) => ({
  name: server.name,
  command: '',
  env: {},
  builtin: true,
  description: server.description,
}))

const MANAGED_NOTION: McpServer = {
  name: NOTION_SERVER,
  command: '',
  env: {},
  managed: true,
  description: 'Hosted Notion MCP, authenticated through Roster.',
}

/**
 * The agent's `mcp_servers` with one server added or removed.
 *
 * Adding is idempotent and appends, so the order someone wired things up in
 * survives a round trip through the UI.
 */
export function withServer(
  names: readonly string[],
  server: string,
  enabled: boolean,
): string[] {
  const without = names.filter((name) => name !== server)
  return enabled ? [...without, server] : without
}

/**
 * Drops anything unrecognised, which includes the `enabledFor` list older
 * files carry — enablement moved to agent.toml, and that list never took
 * effect on its own.
 */
function normalize(entry: Partial<McpServer>): McpServer {
  return {
    name: typeof entry.name === 'string' ? entry.name : 'unknown',
    command: typeof entry.command === 'string' ? entry.command : '',
    env: normalizeEnv(entry.env),
  }
}

/** Only string values survive; a number or object in the file is dropped. */
function normalizeEnv(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      (pair): pair is [string, string] => typeof pair[1] === 'string',
    ),
  )
}
