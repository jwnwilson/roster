/**
 * The line a plan is known by: the first non-blank line of the plan's text.
 *
 * Kept in core, not with the Claude normaliser, because the plan store needs it
 * too and the store must not depend on a runner.
 */
export function summarisePlan(value: unknown): string | null {
  if (typeof value !== 'string') return null

  const first = value.split('\n').find((line) => line.trim() !== '')
  return first === undefined ? null : first.trim()
}
