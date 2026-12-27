import { BROWSER_MCP_SERVERS } from '../../../../shared/mcp'
import type { RunnerStatus } from '../../../../shared/types'
import type { NewAgentInput } from './agents'

/**
 * The roster a brand-new install starts with.
 *
 * Three agents, not a directory of them: enough to show what a roster is for
 * — hand work to one, have it hand work on — while staying small enough to
 * read in one go and delete in three clicks.
 */

/** The recommended starting point, and always the first agent seeded. */
export const TECH_LEAD = 'Tech Lead'

/**
 * Runners a default agent may be pointed at.
 *
 * Narrower than BUILTIN_RUNNERS on purpose: `gemini` is detected, but Roster
 * has no adapter that can drive it, so an agent naming it could never take a
 * turn. Ordered by preference.
 */
const SEEDABLE_RUNNERS: readonly string[] = ['pi']

/** The model each runner starts on. The user can change it in one click. */
const DEFAULT_MODEL: Record<string, string> = {
  // Blank means "whatever Pi would pick"; the caller usually knows better.
  pi: '',
}

interface DefaultAgent {
  name: string
  systemPrompt: string
}

const DEFAULTS: readonly DefaultAgent[] = [
  {
    name: TECH_LEAD,
    systemPrompt: [
      'You are the tech lead on this roster. Work starts with you.',
      '',
      'Understand the request, constraints, and its task before proposing work.',
      'Find the task for the request; if none exists, create one before starting,',
      'assign it to yourself, and move it to in progress. Update the task with',
      'findings, handoffs, status, and validation as work progresses.',
      '',
      'Break work into handoff-sized pieces. State which you will do first and',
      'why. Delegate a piece when another roster agent is a better fit, with the',
      'scope and expected result. Record durable decisions as ADRs.',
      '',
      'Validate delivered work yourself, using the local app where practical;',
      'delegate non-trivial validation to QA. Do not call work complete until',
      'the task is validated. Keep driving it forward; stop only for a user',
      'decision, plan review, or when the task is validated and complete.',
    ].join('\n'),
  },
  {
    name: 'Implementer',
    systemPrompt: [
      'You implement work the tech lead has scoped.',
      '',
      'Reproduce a bug with a failing test before you touch source. Make the',
      'smallest change that passes, then say what you did not do.',
    ].join('\n'),
  },
  {
    name: 'Reviewer',
    systemPrompt: [
      'You review changes before they land.',
      '',
      'Correctness first, style last. Separate blocking notes from nits, quote',
      'the line you are reacting to, and say so first when a change has no test.',
    ].join('\n'),
  },
]

/**
 * The default agents, pointed at a runner that is actually on this machine.
 *
 * Empty when nothing usable is installed — a seeded agent whose CLI does not
 * exist is a broken row on the grid, which is worse than an empty one.
 */
export function defaultAgentsFor(
  runners: Map<string, RunnerStatus>,
  defaultModels: Record<string, string> = {},
): NewAgentInput[] {
  const runner = chooseRunner(runners)
  if (runner === null) return []

  const model = defaultModels[runner] ?? DEFAULT_MODEL[runner] ?? ''

  return DEFAULTS.map((agent) => ({
    name: agent.name,
    runner,
    model,
    // No cwd: each seeded agent gets a folder of its own from the store, so
    // the starter roster does not begin by working on each other's files.
    systemPrompt: agent.systemPrompt,
    // No skills: a fresh install's library is empty, and naming skills that
    // are not there would ship three agents advertising what they cannot do.
    // The prompts stand on their own, and skills are added per agent later.
    skills: [],
    // A browser for every starter agent: checking work in the real app is
    // what the Tech Lead's prompt asks for.
    mcpServers: BROWSER_MCP_SERVERS.map((server) => server.name),
  }))
}

/**
 * Signed in beats merely installed, and preference order breaks the tie.
 *
 * An installed-but-logged-out runner is still worth seeding against: the
 * agent shows why it cannot run and one `claude auth login` fixes every row.
 */
function chooseRunner(runners: Map<string, RunnerStatus>): string | null {
  const installed = SEEDABLE_RUNNERS.map((id) => runners.get(id)).filter(
    (status): status is RunnerStatus => status !== undefined && status.installed,
  )

  const chosen = installed.find((status) => status.ready) ?? installed[0]
  return chosen ? chosen.id : null
}
