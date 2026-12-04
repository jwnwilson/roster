/**
 * Harnesses whose tool calls pass through Roster's approval banner, so the
 * per-agent permission switches mean something there. Codex gates through its
 * own sandbox and has no callback to answer, so its switches would promise
 * what it cannot do.
 */
export const APPROVAL_RUNNERS: ReadonlySet<string> = new Set(['claude', 'pi'])

export function hasApprovalBanner(runner: string): boolean {
  return APPROVAL_RUNNERS.has(runner)
}
