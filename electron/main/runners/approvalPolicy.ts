import { EXIT_PLAN_MODE } from '../../../shared/plans'

/**
 * The per-agent grants that let a tool call run without the approval banner.
 * Each harness reads the same three switches from its agent.toml.
 */
export interface ApprovalGrants {
  /** Every tool runs without asking. */
  autoApprove?: boolean
  /** Shell commands run without asking; every other tool still asks. */
  allowShell?: boolean
  /** MCP tools run without asking; built-in tools still ask. */
  allowMcp?: boolean
}

/** Pi names MCP tools `mcp__<server>__<tool>`, as Claude Code does. */
export function isMcpTool(toolName: string): boolean {
  return toolName.startsWith('mcp__')
}

/**
 * Whether a tool call runs without the approval banner, the same on every
 * harness that has one.
 *
 * A question to the user and the plan review always still ask, whatever the
 * grants say: those are conversations with the user, not permission checks,
 * so skipping them would leave the agent answering itself. Judged by the
 * `questions` field being present, not by parsing it, so a malformed question
 * cannot slip through as an ordinary call and be answered blank.
 *
 * `shellTool` is the harness's own name for its shell tool (`Bash` on Claude
 * Code, `bash` on Pi).
 */
export function decideAutoApprove(
  toolName: string,
  input: Record<string, unknown>,
  grants: ApprovalGrants,
  shellTool: string,
): boolean {
  if (toolName === EXIT_PLAN_MODE) return false
  if ('questions' in input || toolName === 'AskUserQuestion') return false
  if (grants.autoApprove === true) return true
  if (grants.allowShell === true && toolName === shellTool) return true
  return grants.allowMcp === true && isMcpTool(toolName)
}
