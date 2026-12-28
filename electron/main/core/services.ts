/**
 * What the core method table needs from the parts that stay outside core.
 *
 * Each interface is the smallest surface the core calls. The runtime owners
 * (the session manager, terminals, task mentions, plan flow, the Notion client)
 * are large and still live in the main process; the shell passes them in
 * through RosterServices, and TypeScript checks at the wiring site that each
 * one satisfies its interface. Nothing here imports from outside core/ or shared/.
 */
import type { Approval, Plan, Session } from '../../../shared/types'
import type { NotionAuthStatus } from '../../../shared/notion'
import type { PtySize, SendOptions } from '../../../shared/ipc'

/** The person's answer to an approval, as the session manager receives it. */
export interface ApprovalAnswer {
  approved: boolean
  answers?: Record<string, string>
}

/** Drives sessions: creating, sending, cancelling, archiving and approvals. */
export interface SessionRuns {
  create(agentId: string, title?: string, projectId?: string | null, owner?: string | null): Session
  /** `suggestion` marks the hidden turn that proposes the next message; a person's message never sets it. */
  enqueue(sessionId: string, prompt: string, options?: SendOptions & { suggestion?: boolean }): void
  cancel(sessionId: string): void
  /** Stops a session's turn and waits for it to halt; a permanent delete starts here. */
  stop(sessionId: string): Promise<void>
  setArchived(sessionId: string, archived: boolean): Session
  respondToApproval(sessionId: string, approvalId: string, decision: ApprovalAnswer): void
  pendingApprovals(sessionId: string): Approval[]
  allowForSession(sessionId: string, approvalId: string): void
}

/** Terminals attached to sessions. */
export interface Terminals {
  open(sessionId: string, cwd: string, size: PtySize): { shell: string; cwd: string; history: string }
  write(sessionId: string, data: string): void
  resize(sessionId: string, size: PtySize): void
  close(sessionId: string): void
}

/** Starts an agent turn from a comment that mentions it. */
export interface TaskMentionsPort {
  dispatch(taskId: string, text: string): Promise<void>
}

/** The plan approval and revision sequence. */
export interface PlanFlowPort {
  submit(planId: string, text: string, quote?: string): Plan
  approve(planId: string): Plan
}

/** The Notion credential the person connected. */
export interface NotionAuthPort {
  status(): NotionAuthStatus
  clear(): void
}

/** The live Notion MCP connection. */
export interface NotionClientPort {
  beginAuthorization(): Promise<string>
  close(): void
}
