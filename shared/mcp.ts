/**
 * Servers Roster runs itself, in-process, rather than launching.
 *
 * They appear in the MCP list beside the ones from mcp.json and are enabled
 * per agent the same way — by name, in that agent's `mcp_servers`. That is
 * the whole point of listing them: which agents may touch the board is a
 * decision, and the MCP screen is already where per-agent tool access is
 * made. Nothing about them is configurable, so there is no launch command
 * and no environment.
 */
export interface BuiltinMcpServer {
  name: string
  description: string
}

/**
 * Handing work to another agent: list the roster, open a session on one.
 *
 * Not in BUILTIN_MCP_SERVERS and deliberately so — handoff is not opt-in per
 * agent, it is what makes a roster a roster, so there is nothing to enable
 * and nothing to show on the MCP screen. The name is here because both the
 * in-process server Claude gets and the stdio server Codex gets have to agree
 * on it.
 */
export const ROSTER_SERVER = 'roster'

/** The board tools: list, read, update, comment, create. */
export const TASKS_SERVER = 'tasks'

/** Reporting the pull request a built plan ended in. */
export const PLANS_SERVER = 'plans'

/**
 * The project's notes: recall them, and append to them.
 *
 * Gated per agent like the board, and for a sharper reason: a project's
 * notes go to the model on every turn, and they are as sensitive as its
 * tasks. Enabling this is what opts an agent into the project's memory.
 */
export const MEMORY_SERVER = 'memory'

/**
 * Scheduling: ask Roster to send a message later, or on a repeat.
 *
 * Not in BUILTIN_MCP_SERVERS: every agent holds it by default, like handoff,
 * so there is nothing to enable. Agents use it to check on work they are
 * waiting for, and the tech lead uses it to nudge agents whose tasks are
 * sitting in progress or in review.
 */
export const SCHEDULE_SERVER = 'schedule'

export const BUILTIN_MCP_SERVERS: readonly BuiltinMcpServer[] = [
  {
    name: TASKS_SERVER,
    // Sits where a launch command sits on the other cards, so it has to read
    // at a glance rather than explain the whole feature.
    description: 'Assign, move, comment on and file tasks on the shared board.',
  },
  {
    name: PLANS_SERVER,
    description: 'Report the pull request a plan was built into, so Roster can link to it.',
  },
  {
    name: MEMORY_SERVER,
    description: "Recall and add to the project's notes, so each session starts where the last left off.",
  },
]

export function isBuiltinMcpServer(name: string): boolean {
  return BUILTIN_MCP_SERVERS.some((server) => server.name === name)
}

/* -------------------------------------------------------------------------
 * Notion.
 *
 * Roster proxies this hosted server locally for every enabled agent. It is
 * kept in the registry vocabulary so agent.toml continues to control access,
 * but its command is never read from mcp.json and no token is configurable.
 * ---------------------------------------------------------------------- */

export const NOTION_SERVER = 'notion'

/**
 * Published by Notion, not under the reference servers' name — so the
 * registry's `@modelcontextprotocol/server-<name>` guess does not work here
 * and the entry carries this instead.
 */
export const NOTION_MCP_COMMAND = 'Roster managed — connect Notion with OAuth'

/**
 * Browser servers every install has, so any agent can be given a browser.
 *
 * Both drive the installed Google Chrome. Playwright gives page actions and
 * accessibility snapshots; Chrome DevTools adds console, network and
 * performance inspection. Both run headless with a throwaway profile, so an
 * agent never sees your cookies or logged-in sessions.
 */
export const PLAYWRIGHT_SERVER = 'playwright'
export const CHROME_DEVTOOLS_SERVER = 'chrome-devtools'

export const BROWSER_MCP_SERVERS: readonly { name: string; command: string; description: string }[] = [
  {
    name: PLAYWRIGHT_SERVER,
    command: 'npx -y @playwright/mcp@latest --headless --isolated',
    description: 'Drive headless Chrome: open pages, click, type, read the page and take screenshots.',
  },
  {
    name: CHROME_DEVTOOLS_SERVER,
    command: 'npx -y chrome-devtools-mcp@latest --headless --isolated',
    description: 'Drive headless Chrome with DevTools: console, network requests, performance traces.',
  },
]

/**
 * Whether a tool belongs to one of the browser servers, by its Pi tool name.
 *
 * Pi names MCP tools `mcp__<server>__<tool>` with the server name made safe
 * for a tool name — `chrome-devtools` arrives as `chrome_devtools`.
 */
export function isBrowserMcpTool(toolName: string): boolean {
  return BROWSER_MCP_SERVERS.some((server) =>
    toolName.startsWith(`mcp__${server.name.replace(/[^A-Za-z0-9_]/g, '_')}__`),
  )
}
