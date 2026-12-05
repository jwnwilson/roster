import type { DesktopTestResult } from '../../../shared/desktop'
import { z } from 'zod'
import type { Agent, Question } from '../../../shared/types'
import { ROSTER_SERVER } from '../../../shared/mcp'
import { SESSION_NAME_MAX_LENGTH } from '../../../shared/sessions'

/**
 * The roster tools an agent can call.
 *
 * This is what makes handoff real rather than decorative: an agent asks
 * Roster to open a session on another agent, and Roster records the spawn so
 * both sides show the link.
 */
export interface RosterTools {
  /** The main process confirms every invocation before native input. */
  testLocalDesktop?(): Promise<DesktopTestResult>
  listAgents(): Agent[]
  /**
   * Returns the label to show on the handoff pill, and whether the receiving
   * agent's turn was actually started — see SessionManager.MAX_HANDOFF_DEPTH.
   */
  openSession(input: { toAgentId: string; title: string; brief: string }): {
    sessionId: string
    label: string
    started: boolean
  }
  /** Archives a direct child of this bound session; see close_session. */
  closeSession(sessionId: string): Promise<boolean>
  /**
   * Pauses the turn until the person answers in Roster. The answers are keyed
   * by the question text, matching the shape Roster already stores.
   */
  requestUserDecision(questions: Question[]): Promise<{ approved: boolean; answers: Record<string, string> }>
  /**
   * Names the session this agent is running in, and returns the name as
   * stored — null when normalisation left nothing. Bound to the caller's own
   * session, so an agent cannot rename another one.
   */
  renameSession(name: string): string | null
  /**
   * Delivers a message into another live session, from the caller's own.
   *
   * Refusals come back as a reason the sender can read rather than a throw:
   * an agent that asked for a session which is gone needs to be told so, and
   * should not be left guessing whether the text arrived.
   */
  messageSession(input: {
    toSessionId: string
    text: string
  }): { ok: true; recipient: string; queued: boolean } | { ok: false; reason: string }
}

/**
 * Every tool this server registers, as the SDK namespaces them.
 *
 * Exported so the runner's allowlist cannot drift from what is actually
 * registered. Desktop testing has its own native confirmation in the main
 * process; the remaining tools are app affordances. A missing name silently
 * blocks on the runner's approval gate instead.
 */
export const ROSTER_TOOL_NAMES = [
  'mcp__roster__test_local_desktop',
  'mcp__roster__list_agents',
  'mcp__roster__open_session',
  'mcp__roster__close_session',
  'mcp__roster__request_user_decision',
  'mcp__roster__rename_session',
  'mcp__roster__send_message',
] as const

export const SEND_MESSAGE_SCHEMA = {
  session_id: z.string().describe('The id of the session to message.'),
  text: z.string().min(1).describe('What to say. The recipient reads it as written.'),
}

export const OPEN_SESSION_SCHEMA = {
  agent_id: z.string().describe('The id of the agent to hand work to.'),
  title: z.string().describe('A short title for the session, shown on its tab.'),
  brief: z.string().describe('What that agent should do. It sees this as its first message.'),
}

export const CLOSE_SESSION_SCHEMA = {
  session_id: z
    .string()
    .describe('The id of a direct child session to archive. It can be restored later.'),
}

export const RENAME_SESSION_SCHEMA = {
  name: z
    .string()
    .min(1)
    .max(SESSION_NAME_MAX_LENGTH)
    .describe('A concise name for this session, summarising what the person asked for in it.'),
}

export const REQUEST_USER_DECISION_SCHEMA = {
  questions: z
    .array(
      z.object({
        question: z.string().min(1).describe('The decision the user needs to make.'),
        header: z.string().min(1).max(12).describe('A short label displayed above the question.'),
        multi_select: z.boolean().describe('Whether the user may choose more than one option.'),
        options: z
          .array(
            z.object({
              label: z.string().min(1).max(40).describe('The option shown to the user.'),
              description: z.string().min(1).describe('What choosing this option means.'),
            }),
          )
          .min(2)
          .max(3)
          .describe('Two or three choices for the user.'),
      }),
    )
    .min(1)
    .max(3)
    .describe('The questions to show in Roster.'),
}

/**
 * Builds an in-process MCP server exposing the roster tools.
 *
 * Created lazily with the SDK's own factory so the module graph does not pull
 * in the SDK runtime for callers that only normalise events.
 */
export async function createRosterMcpServer(
  tools: RosterTools,
  currentAgentId: string,
): Promise<unknown> {
  const { createSdkMcpServer, tool } = await import('@anthropic-ai/claude-agent-sdk')

  return createSdkMcpServer({
    name: ROSTER_SERVER,
    version: '1.0.0',
    tools: buildRosterTools(tools, currentAgentId, tool),
  })
}

type ToolFactory = typeof import('@anthropic-ai/claude-agent-sdk').tool

/**
 * The tool definitions themselves, given a factory to build them with.
 *
 * Exported for the same reason its siblings are: the handlers can be
 * exercised without standing up the SDK, and — since a Codex agent gets these
 * same tools through a stdio server rather than an in-process one — there is
 * one definition of each tool rather than one per runner.
 */
export function buildRosterTools(
  tools: RosterTools,
  currentAgentId: string,
  tool: ToolFactory,
) {
  const listAgents = tool(
    'list_agents',
    'List the other agents on this roster, so you can choose one to hand work to.',
    {},
    async () => {
      const others = tools
        .listAgents()
        .filter((agent) => agent.id !== currentAgentId && agent.status !== 'error')
        .map((agent) => `${agent.id} — ${agent.name}: ${firstLine(agent.systemPrompt)}`)

      return {
        content: [
          {
            type: 'text' as const,
            text: others.length === 0 ? 'No other agents are available.' : others.join('\n'),
          },
        ],
      }
    },
  )

  const openSession = tool(
    'open_session',
    'Hand work to another agent by opening a session on it. Use list_agents first.',
    OPEN_SESSION_SCHEMA,
    async (args: { agent_id: string; title: string; brief: string }) => {
      const known = tools.listAgents().some((agent) => agent.id === args.agent_id)
      if (!known) {
        return {
          content: [{ type: 'text' as const, text: `No agent with id "${args.agent_id}".` }],
          isError: true,
        }
      }

      const { sessionId, label, started } = tools.openSession({
        toAgentId: args.agent_id,
        title: args.title,
        brief: args.brief,
      })

      // Said plainly either way: the agent decides what to do next based on
      // this sentence, and "it will pick the work up" when nothing did is
      // how a handoff turns into work quietly going missing.
      return {
        content: [
          {
            type: 'text' as const,
            text: started
              ? `Opened "${label}" (session ${sessionId}) and it is working on the brief now. ` +
                `To message it, use send_message with session_id ${sessionId}.`
              : `Opened "${label}" (session ${sessionId}), but too many handoffs deep to start it automatically. ` +
                'It is on the roster with the brief, waiting for a person to send it.',
          },
        ],
      }
    },
  )

  const closeSession = tool(
    'close_session',
    'Archive one direct child session that you opened. Archiving puts it away out of the roster ' +
      'but keeps its transcript, plans and spend, and a later mention on its task brings it back. ' +
      'Nothing is deleted; only a person can permanently delete a session.',
    CLOSE_SESSION_SCHEMA,
    async (args: { session_id: string }) => {
      let archived: boolean
      try {
        archived = await tools.closeSession(args.session_id)
      } catch (cause) {
        // A child with a turn in flight: archiving waits for it to stop.
        const reason = cause instanceof Error ? cause.message : String(cause)
        return { content: [{ type: 'text' as const, text: `Not archived: ${reason}.` }], isError: true }
      }
      if (!archived) {
        return {
          content: [
            {
              type: 'text' as const,
              text: 'That session is not an active direct child of this session: it is not one you opened, or it is already archived.',
            },
          ],
          isError: true,
        }
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: 'Archived the child session. Its transcript is kept, and it can be restored.',
          },
        ],
      }
    },
  )

  const requestUserDecision = tool(
    'request_user_decision',
    'Ask the user to make a decision in Roster. Use this when work cannot continue without their choice.',
    REQUEST_USER_DECISION_SCHEMA,
    async (args: {
      questions: Array<{
        question: string
        header: string
        multi_select: boolean
        options: Array<{ label: string; description: string }>
      }>
    }) => {
      const decision = await tools.requestUserDecision(
        args.questions.map((question) => ({
          question: question.question,
          header: question.header,
          multiSelect: question.multi_select,
          options: question.options,
        })),
      )

      if (!decision.approved) {
        return {
          content: [{ type: 'text' as const, text: 'The user declined to make that decision.' }],
          isError: true,
        }
      }

      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ answers: decision.answers }) }],
      }
    },
  )

  const renameSession = tool(
    'rename_session',
    'Give this session a concise name summarising what the person first asked for in it. ' +
      'Shown on the session tab in place of the generic title. Call it once, early in the session.',
    RENAME_SESSION_SCHEMA,
    async (args: { name: string }) => {
      const stored = tools.renameSession(args.name)
      if (stored === null) {
        return {
          content: [{ type: 'text' as const, text: 'A session name cannot be blank.' }],
          isError: true,
        }
      }
      return { content: [{ type: 'text' as const, text: `Named this session "${stored}".` }] }
    },
  )

    const sendMessage = tool(
    'send_message',
    'Send a message into another agent\'s session, so you can work with that agent directly. ' +
      'The message lands in that session as a note from you, with your session id, and starts its ' +
      'next turn (or waits behind its current one). To reply, send to the session id in the message. ' +
      'Use list_agents or a session id you were given; you cannot message your own session.',
    SEND_MESSAGE_SCHEMA,
    async (args: { session_id: string; text: string }) => {
      const result = tools.messageSession({ toSessionId: args.session_id, text: args.text })
      if (!result.ok) {
        return { content: [{ type: 'text' as const, text: result.reason }], isError: true }
      }
      const queued = result.queued
        ? ' It is busy, so the message is queued behind its current turn.'
        : ''
      return {
        content: [{ type: 'text' as const, text: `Sent to ${result.recipient}.${queued}` }],
      }
    },
  )

  const testLocalDesktop = tool(
    'test_local_desktop',
    'Test keyboard control on the Mac running Roster. Asks the user to confirm in the app, opens a disposable Roster window, types a fixed test phrase using native events, and returns verified text and a screenshot of only that window. Cannot control other apps or a remote laptop. Requires macOS Accessibility permission configured in Desktop.',
    {},
    async () => {
      try {
        if (!tools.testLocalDesktop) throw new Error('Local desktop testing is unavailable in this session.')
        const result = await tools.testLocalDesktop()
        return { content: [
          { type: 'text' as const, text: `Local keyboard control verified. Read back: ${result.observed}` },
          { type: 'image' as const, mimeType: 'image/png', data: result.screenshot.replace(/^data:image\/png;base64,/, '') },
        ] }
      } catch (cause) {
        return { isError: true, content: [{ type: 'text' as const, text: cause instanceof Error ? cause.message : String(cause) }] }
      }
    },
  )
  return [
    testLocalDesktop,
    listAgents,
    openSession,
    closeSession,
    requestUserDecision,
    renameSession,
    sendMessage,
  ]
}

function firstLine(prompt: string): string {
  const line = prompt.split('\n')[0]?.trim() ?? ''
  return line === '' ? 'no system prompt' : line
}
