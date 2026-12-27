import { Desktop } from './Desktop'
import { useState } from 'react'
import type { Agent, McpServer, RegistryEntry } from '@shared/types'
import { ScreenHeader, SectionLabel, Segmented } from '@/components/primitives'
import { ServerGlyph } from '@/components/ServerGlyph'
import { BROWSER_MCP_SERVERS, NOTION_MCP_COMMAND } from '@shared/mcp'
import { useRoster, type McpTab } from '@/state/store'
import { McpServerModal, type McpServerDraft } from './McpServerModal'
import { platformCapabilities } from '@/platform/capabilities'

const TABS = [
  { value: 'installed' as const, label: 'Installed' },
  { value: 'registry' as const, label: 'Registry' },
  { value: 'desktop' as const, label: 'Desktop' },
]

/** The desktop check types into the screen, so a browser has no such tab. */
function tabsFor(): typeof TABS {
  return platformCapabilities().desktopTests ? TABS : TABS.filter((tab) => tab.value !== 'desktop')
}

/**
 * A static catalogue of well-known servers. Installing from here writes into
 * mcp.json; nothing is fetched from the network.
 */
const REGISTRY: RegistryEntry[] = [
  { category: 'Code & repos', name: 'github', description: 'Issues, pull requests, and file contents across your repositories.', author: 'modelcontextprotocol' },
  { category: 'Code & repos', name: 'gitlab', description: 'Merge requests, pipelines, and repository browsing.', author: 'community' },
  { category: 'Code & repos', name: 'sentry', description: 'Read error events and stack traces from your projects.', author: 'sentry' },
  { category: 'Data', name: 'postgres', description: 'Query a Postgres database with a read-only role.', author: 'modelcontextprotocol' },
  { category: 'Data', name: 'sqlite', description: 'Open and query local SQLite files.', author: 'community' },
  { category: 'Data', name: 'bigquery', description: 'Run scoped queries against BigQuery datasets.', author: 'community' },
  { category: 'Workspace', name: 'linear', description: 'Read and update issues, cycles, and project status.', author: 'linear' },
  { category: 'Workspace', name: 'slack', description: 'Search channels and post messages as a bot user.', author: 'community' },
  ...BROWSER_MCP_SERVERS.map((server) => ({
    category: 'Browser',
    name: server.name,
    description: server.description,
    author: server.name === 'playwright' ? 'microsoft' : 'google',
    command: server.command,
  })),
  { category: 'Workspace', name: 'notion', description: 'Read and update a Notion workspace. Your browser will ask you to sign in on first use.', author: 'notion', command: NOTION_MCP_COMMAND },
]

const CATEGORIES = ['Code & repos', 'Data', 'Browser', 'Workspace']

export function McpServers() {
  const tab = useRoster((s) => s.mcpTab)
  const setTab = useRoster((s) => s.setMcpTab)
  const servers = useRoster((s) => s.mcpServers)
  const setMcpServers = useRoster((s) => s.setMcpServers)
  const [editing, setEditing] = useState<McpServerDraft | null>(null)

  return (
    <div className="flex h-full flex-col">
      <ScreenHeader title="MCP servers">
        <Segmented
          ariaLabel="MCP view"
          options={tabsFor()}
          value={tab}
          onChange={(value: McpTab) => setTab(value)}
        />
      </ScreenHeader>

      {tab === 'installed' && <Installed onEdit={setEditing} />}
      {tab === 'registry' && <Registry onEdit={setEditing} />}
      {tab === 'desktop' && <Desktop />}

      {editing ? (
        <McpServerModal
          draft={editing}
          existing={servers.find((s) => s.name === editing.name) ?? null}
          onClose={() => setEditing(null)}
          onSaved={setMcpServers}
        />
      ) : null}
    </div>
  )
}

interface EditsServers {
  onEdit: (draft: McpServerDraft) => void
}

function Installed({ onEdit }: EditsServers) {
  const servers = useRoster((s) => s.mcpServers)
  const agents = useRoster((s) => s.agents)
  const setAgents = useRoster((s) => s.setAgents)

  async function toggle(server: string, agentId: string, enabled: boolean): Promise<void> {
    await window.roster.mcp.setEnabled(server, agentId, enabled)
    // Enablement lives in agent.toml, so it is the agents that changed.
    // Re-read rather than patching locally, so the UI reflects the file.
    setAgents(await window.roster.agents.list())
  }

  if (servers.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center text-md text-dim">
        No MCP servers configured yet.
      </div>
    )
  }

  return (
    <div className="flex min-h-0 max-w-[940px] flex-1 flex-col gap-[10px] overflow-y-auto px-[22px] py-[18px]">
      {servers.map((server) => (
        <article
          key={server.name}
          className="relative flex flex-col gap-[11px] rounded-[9px] border border-line bg-card px-[15px] py-[13px] hover:border-line-hover"
          data-hoverable
        >
          {server.builtin || server.managed ? (
            // Nothing to configure — no command, no environment. The card is
            // here for the chips below it, so it is not a button.
            <div className="flex items-center gap-[10px]">
              <ServerGlyph name={server.name} />
              <h2 className="m-0 text-xl font-semibold">{server.name}</h2>
              <span className="flex-none rounded-chip border border-line-input px-[7px] py-[1px] text-xs text-dim">
                {server.builtin ? 'Built in' : 'Managed'}
              </span>
              <span className="truncate text-sm text-dim-2">{server.description}</span>
              <AgentCount agents={agents} server={server.name} />
            </div>
          ) : (
            <button
              type="button"
              aria-label={`Configure ${server.name}`}
              onClick={() =>
                onEdit({ name: server.name, command: server.command, installing: false })
              }
              className="flex cursor-pointer items-center gap-[10px] border-0 bg-transparent p-0 text-left after:absolute after:inset-0 after:content-['']"
            >
              <ServerGlyph name={server.name} />
              <h2 className="m-0 text-xl font-semibold">{server.name}</h2>
              <span className="truncate font-mono text-sm text-dim-2">{server.command}</span>
              <AgentCount agents={agents} server={server.name} />
            </button>
          )}

          <div className="relative z-[1] flex flex-wrap gap-[7px]">
            {agents.map((agent) => {
              const on = agent.mcpServers.includes(server.name)
              return (
                <button
                  key={agent.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() => void toggle(server.name, agent.id, !on)}
                  className={`flex cursor-pointer items-center gap-[7px] rounded-[20px] border px-[9px] py-[4px] font-ui text-base ${
                    on
                      ? 'border-accent-line bg-accent-surface text-accent-text'
                      : 'border-line-input bg-transparent text-dim'
                  }`}
                  data-hoverable
                >
                  <span
                    aria-hidden
                    className="h-[5px] w-[5px] rounded-full"
                    style={{ background: on ? 'var(--color-accent)' : 'var(--color-off)' }}
                  />
                  {agent.name.replace(' Agent', '')}
                </button>
              )
            })}
          </div>
        </article>
      ))}
    </div>
  )
}

/** How many agents name this server in their `mcp_servers`. */
function countEnabled(agents: Agent[], server: string): number {
  return agents.filter((agent) => agent.mcpServers.includes(server)).length
}

function AgentCount({ agents, server }: { agents: Agent[]; server: string }) {
  const count = countEnabled(agents, server)
  return (
    <span className="ml-auto flex-none text-base text-dim">
      {count === 1 ? '1 agent' : `${count} agents`}
    </span>
  )
}

/**
 * The launch command Roster writes when installing from the registry.
 *
 * The `@modelcontextprotocol/server-<name>` pattern was true of the reference
 * servers and is not true in general, so an entry may name its own command.
 * Anything still relying on the pattern is a guess, and a wrong one produces
 * a server that simply never starts.
 */
function launchCommandFor(entry: RegistryEntry): string {
  return entry.command ?? `npx @modelcontextprotocol/server-${entry.name}`
}

function Registry({ onEdit }: EditsServers) {
  const servers = useRoster((s) => s.mcpServers)
  const installed = new Set(servers.map((s) => s.name))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-[22px] overflow-y-auto px-[22px] py-[18px]">
      {CATEGORIES.map((category) => (
        <section key={category} className="flex flex-col gap-[11px]">
          <SectionLabel>{category}</SectionLabel>
          <div className="grid gap-[11px] [grid-template-columns:repeat(auto-fill,minmax(232px,1fr))]">
            {REGISTRY.filter((entry) => entry.category === category).map((entry) => (
              <article
                key={entry.name}
                className="relative flex flex-col gap-[9px] rounded-[9px] border border-line bg-card p-[13px] hover:border-line-hover"
                data-hoverable
              >
                <button
                  type="button"
                  aria-label={`Configure ${entry.name}`}
                  onClick={() =>
                    onEdit({
                      name: entry.name,
                      command: launchCommandFor(entry),
                      installing: !installed.has(entry.name),
                    })
                  }
                  className="flex cursor-pointer items-center gap-[9px] border-0 bg-transparent p-0 text-left after:absolute after:inset-0 after:content-['']"
                >
                  <ServerGlyph name={entry.name} size={20} />
                  <h3 className="m-0 text-lg font-semibold">{entry.name}</h3>
                </button>
                <p className="m-0 min-h-[36px] text-md leading-[1.5] text-muted-2">
                  {entry.description}
                </p>
                <div className="relative z-[1] flex items-center gap-[8px]">
                  <span className="font-mono text-xs text-faint-2">{entry.author}</span>
                  <button
                    type="button"
                    disabled={installed.has(entry.name)}
                    onClick={() =>
                      onEdit({
                        name: entry.name,
                        command: launchCommandFor(entry),
                        installing: true,
                      })
                    }
                    className="ml-auto cursor-pointer rounded-chip border border-line-active bg-transparent px-[10px] py-[3px] font-ui text-base font-medium text-accent-text hover:border-accent disabled:cursor-default disabled:opacity-40"
                    data-hoverable
                  >
                    {installed.has(entry.name) ? 'Installed' : 'Install'}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
}
