import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  ModelInfo,
  ProviderSummary,
  RunnerStatus,
  SignInMethod,
  SignInResult,
} from '../../../../shared/types'
import { isBrowserMcpTool } from '../../../../shared/mcp'
import { planInstruction } from '../../sessions/planPrompt'
import { rosterHome } from '../../store/paths'
import { describeCommand } from '../claude'
import { decideAutoApprove, type ApprovalGrants } from '../approvalPolicy'
import { parseQuestions } from '../questions'
import type { BuiltinToolDefinition } from '../toolDefinitions'
import type { ApprovalDecision, Runner, RunnerEvent, StartOptions } from '../types'
import { modelKey, resolveModel, toModelInfo } from './models'
import { providerAuthInfo, summarizeProviders } from './providers'
import {
  forgetProvider,
  isModelUnavailable,
  markAvailable,
  markUnavailable,
  unavailableModels,
} from './availability'
import { createPiNormalizer, resultText, totalsFrom } from './normalize'
import {
  askToSignIn,
  explainSignInFailure,
  type LoginInteraction,
  explainUnavailableModel,
  loginInteraction,
  signInMethods,
  type ProviderAuthInfo,
  type SignInApproval,
} from './signIn'

/**
 * Backs every agent with Pi, in process, through its SDK.
 *
 * Roster is a UI over Pi: Pi owns the agent loop, the model call, the tools
 * and the transcript; Roster decides what the agent may do and shows it.
 *
 * - Approvals are a Pi `tool_call` handler that does not return until the
 *   user has answered, so the gate is real rather than a notification.
 * - Roster's own tools (handoff, board, plans, memory) are plain Pi tools
 *   calling straight into the session manager — no MCP bridge.
 * - The CLI's session file is the resume handle, so a session survives a
 *   restart of Roster.
 */

/** Tools that only look. Everything else — shell, edits, MCP — asks first. */
const UNGATED_BUILTINS = new Set(['read', 'grep', 'find', 'ls'])

/** Pi's name for its shell tool; Claude Code's is `Bash`. */
export const PI_SHELL_TOOL = 'bash'

/**
 * Whether Pi may run a tool call without asking. Looking tools, Roster's own
 * tools and the browser never ask; otherwise the agent's grants decide, the
 * same rules the Claude runner applies.
 */
export function piRunsWithoutAsking(
  toolName: string,
  input: Record<string, unknown>,
  grants: ApprovalGrants,
  rosterToolNames: ReadonlySet<string>,
): boolean {
  if (UNGATED_BUILTINS.has(toolName) || rosterToolNames.has(toolName)) return true
  // A browser check is dozens of clicks; asking for each would make one
  // unusable. The browser is headless with a throwaway profile, and the agent
  // only has it if it was given it.
  if (isBrowserMcpTool(toolName)) return true
  return decideAutoApprove(toolName, input, grants, PI_SHELL_TOOL)
}

/** What planning may use: looking, and Roster's own tools. */
const PLAN_TOOLS = ['read', 'grep', 'find', 'ls']

/** Pi's defaults are read, bash, edit and write; the search tools are worth having. */
const EXTRA_TOOLS = ['+grep', '+find', '+ls']

type PiSdk = typeof import('@earendil-works/pi-coding-agent')

interface PendingApproval {
  resolve(decision: ApprovalDecision): void
}

/** Where Pi keeps the transcripts of Roster's sessions. */
export function piSessionsDir(): string {
  return join(rosterHome(), 'pi-sessions')
}

export class PiRunner implements Runner {
  readonly id = 'pi'

  /**
   * Opens a sign-in page in the user's browser. Electron's shell by default;
   * replaced in tests.
   */
  openUrl: (url: string) => void = (url) => {
    void import('electron').then(({ shell }) => shell.openExternal(url)).catch(() => {})
  }

  private pending = new Map<string, PendingApproval>()
  private sdk: Promise<PiSdk> | null = null

  /** Imported lazily: tests that touch only the normalizer never load Pi. */
  private load(): Promise<PiSdk> {
    this.sdk ??= import('@earendil-works/pi-coding-agent')
    return this.sdk
  }

  /**
   * A fresh runtime per call, deliberately: it reads Pi's auth.json, and a
   * `/login` done in a terminal should be picked up without restarting Roster.
   */
  private async runtime() {
    const sdk = await this.load()
    return sdk.ModelRuntime.create()
  }

  async warmUp(): Promise<void> {
    await this.load()
  }

  async detect(): Promise<RunnerStatus> {
    try {
      const runtime = await this.runtime()
      const available = await runtime.getAvailable()
      const providers = [...new Set(available.map((model) => model.provider))]
      const subscription = providers.some((provider) => runtime.isUsingSubscription(provider))
      const sdk = await this.load()

      return {
        id: 'pi',
        provider: providers.length > 0 ? `Pi · ${providers.join(', ')}` : 'Pi',
        installed: true,
        ready: available.length > 0,
        auth: available.length === 0 ? 'none' : subscription ? 'subscription' : 'api-key',
        version: sdk.VERSION,
        ...(available.length === 0
          ? { detail: 'no model provider is signed in — sign in from the welcome card or an agent\'s model settings' }
          : {}),
      }
    } catch (cause) {
      return {
        id: 'pi',
        provider: 'Pi',
        installed: false,
        ready: false,
        auth: 'none',
        detail: `Pi could not start: ${describe(cause)}`,
      }
    }
  }

  /**
   * Every model Pi knows, signed-in providers first. A model whose provider
   * is not signed in is still offered: choosing it is how you sign in, since
   * the agent asks to the first time it runs on it.
   */
  async models(): Promise<ModelInfo[]> {
    try {
      const runtime = await this.runtime()
      const available = await runtime.getAvailable()
      const signedIn = new Set(available.map((model) => model.provider))
      const refused = unavailableModels()
      return toModelInfo(runtime.getModels(), signedIn, (id) => runtime.getProvider(id)?.name).map(
        (info) => {
          const known = refused[info.id]
          return known && info.signedIn !== false ? { ...info, unavailable: known.reason } : info
        },
      )
    } catch {
      return []
    }
  }

  /**
   * Asks each of a signed-in provider's models for a one-word reply, and
   * records which ones the account is refused. A handful of tiny requests,
   * run only when asked, so the picker can grey out what would fail.
   */
  async checkModels(providerId: string): Promise<ModelInfo[]> {
    const runtime = await this.runtime()
    const available = (await runtime.getAvailable()).filter((model) => model.provider === providerId)

    const probe = async (model: (typeof available)[number]): Promise<void> => {
      const key = modelKey(model)
      try {
        const reply = await runtime.completeSimple(model, {
          messages: [{ role: 'user', content: 'Reply with: ok', timestamp: Date.now() }],
        })
        const failure = reply.stopReason === 'error' ? (reply.errorMessage ?? '') : ''
        if (failure !== '' && isModelUnavailable(failure)) markUnavailable(key, failure)
        else if (failure === '') markAvailable(key)
      } catch (cause) {
        const message = describe(cause)
        if (isModelUnavailable(message)) markUnavailable(key, message)
      }
    }

    // A few at a time: a provider can list dozens, and none of them needs to
    // wait on the others.
    for (let i = 0; i < available.length; i += 4) {
      await Promise.all(available.slice(i, i + 4).map(probe))
    }
    return this.models()
  }

  /** Records a model the account is refused, and says so in plain words. */
  private explainModelError(
    key: string,
    event: Extract<RunnerEvent, { kind: 'error' }>,
  ): Extract<RunnerEvent, { kind: 'error' }> {
    if (!isModelUnavailable(event.message)) return event
    markUnavailable(key, event.message)
    return { kind: 'error', message: explainUnavailableModel(key, event.message) }
  }

  /** The `provider/id` Pi would choose with nothing named, or '' when none is usable. */
  async defaultModel(): Promise<string> {
    const models = (await this.models()).filter(
      (model) => model.signedIn !== false && model.unavailable === undefined,
    )
    const sdk = await this.load()
    const settings = sdk.SettingsManager.create(process.cwd(), sdk.getAgentDir())
    const preferred = `${settings.getDefaultProvider() ?? ''}/${settings.getDefaultModel() ?? ''}`
    return models.find((model) => model.id === preferred)?.id ?? models[0]?.id ?? ''
  }

  async *run(prompt: string, options: StartOptions): AsyncIterable<RunnerEvent> {
    if (!existsSync(options.cwd)) {
      yield { kind: 'error', message: `working directory does not exist: ${options.cwd}` }
      yield { kind: 'done', runnerSessionId: options.resumeFrom ?? '' }
      return
    }

    const sdk = await this.load()
    const runtime = await sdk.ModelRuntime.create()
    let available = await runtime.getAvailable()
    const agentDir = sdk.getAgentDir()
    const settings = sdk.SettingsManager.create(options.cwd, agentDir)
    const preferred = { provider: settings.getDefaultProvider(), model: settings.getDefaultModel() }

    // This turn's approvals, so ending it answers only its own — several
    // sessions can be waiting on the one runner at once.
    const owned = new Set<string>()

    let model = resolveModel(options.model, available, preferred)

    // Named, known to Pi, but its provider is not signed in: ask to sign in
    // rather than fail. Only for a model the agent actually names.
    const unsigned =
      model === undefined && options.model.trim() !== ''
        ? resolveModel(options.model, runtime.getModels())
        : undefined
    if (unsigned) {
      const outcome = await this.signIn(runtime, unsigned.provider, owned, options)
      if (outcome !== true) {
        this.failApprovals(owned, 'The run ended')
        // Stopped by the user is not a failure; say nothing.
        if (!options.signal.aborted) yield { kind: 'error', message: outcome }
        yield { kind: 'done', runnerSessionId: options.resumeFrom ?? '' }
        return
      }
      available = await runtime.getAvailable()
      model = resolveModel(options.model, available, preferred)
    }

    if (!model) {
      yield {
        kind: 'error',
        message:
          available.length === 0
            ? 'No model provider is signed in — sign in from the welcome card, or pick a model in the agent\'s settings'
            : `model "${options.model}" is not available in Pi — pick another in the agent's settings`,
      }
      yield { kind: 'done', runnerSessionId: options.resumeFrom ?? '' }
      return
    }

    const builtinTools = options.builtinTools ?? []
    const grants: ApprovalGrants = {
      autoApprove: options.autoApprove === true,
      allowShell: options.allowShell === true,
      allowMcp: options.allowMcp === true,
    }
    const rosterToolNames = new Set(builtinTools.map((tool) => tool.name))

    const appendSystemPrompt = [
      options.systemPrompt.trim(),
      options.planMode === true ? planInstruction() : '',
    ].filter((part) => part !== '')

    const mcpServers = Object.entries(options.mcpServers).map(([name, spec]) => ({
      name,
      source: 'roster',
      scope: 'global' as const,
      config: {
        command: spec.command,
        args: spec.args,
        ...(Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
        exposure: 'direct' as const,
      },
    }))

    const loader = new sdk.DefaultResourceLoader({
      cwd: options.cwd,
      agentDir,
      // Roster owns this agent's configuration: its skills and MCP servers are
      // what agent.toml names, not whatever is in the user's ~/.pi. Project
      // context files (AGENTS.md and friends) still load — they are the repo's.
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      additionalSkillPaths: options.skills.map((skill) => skill.path),
      appendSystemPrompt,
      extensionFactories: [
        (pi) => {
          pi.on('tool_call', async (event) => {
            if (
              piRunsWithoutAsking(event.toolName, toRecord(event.input), grants, rosterToolNames)
            ) {
              return undefined
            }
            if (options.signal.aborted) return { block: true, reason: 'The run was stopped' }
            const decision = await this.requestApproval(
              event.toolName,
              toRecord(event.input),
              owned,
              options.onApproval,
            )
            return decision.approved
              ? undefined
              : { block: true, reason: decision.reason ?? 'Denied by the user' }
          })
        },
        ...(mcpServers.length > 0
          ? [sdk.createMcpExtension({ loadConfig: () => ({ servers: mcpServers, errors: [] }) })]
          : []),
      ],
    })
    await loader.reload()

    const sessionManager =
      options.resumeFrom !== undefined && existsSync(options.resumeFrom)
        ? options.fork === true
          ? sdk.SessionManager.forkFrom(options.resumeFrom, options.cwd, piSessionsDir())
          : sdk.SessionManager.open(options.resumeFrom, piSessionsDir(), options.cwd)
        : sdk.SessionManager.create(options.cwd, piSessionsDir())

    const { session } = await sdk.createAgentSession({
      cwd: options.cwd,
      agentDir,
      modelRuntime: runtime,
      model,
      resourceLoader: loader,
      sessionManager,
      // In-memory: compaction and retries on, nothing from the user's own Pi
      // settings changing what an agent does behind Roster's back.
      settingsManager: sdk.SettingsManager.inMemory({}),
      tools:
        options.planMode === true
          ? [...PLAN_TOOLS, ...rosterToolNames]
          : EXTRA_TOOLS,
      customTools: builtinTools.map(toPiTool),
    })

    const queue = new EventQueue<RunnerEvent>()
    const normalizer = createPiNormalizer(totalsFrom(session.messages), {
      contextWindow: model.contextWindow,
    })
    // Set when the provider rejects the credential, so the turn can offer a
    // fresh sign-in rather than fail the same way on every message after.
    let rejected = false
    const unsubscribe = session.subscribe((event) => {
      for (const out of normalizer.handle(event)) {
        if (out.kind === 'error' && isAuthFailure(out.message)) rejected = true
        queue.push(out.kind === 'error' ? this.explainModelError(modelKey(model), out) : out)
      }
    })

    const onAbort = (): void => {
      // An approval still open would hold the tool call, and with it the
      // abort, until somebody answered it.
      this.failApprovals(owned, 'The run was stopped')
      void session.abort()
    }
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })

    try {
      if (mcpServers.length > 0) await session.bindExtensions({})

      const sessionFile = session.sessionFile ?? ''
      if (sessionFile !== '') queue.push({ kind: 'session', runnerSessionId: sessionFile })

      const attempt = async (text: string): Promise<void> => {
        rejected = false
        try {
          await session.prompt(text)
        } catch (cause) {
          if (options.signal.aborted) return
          const message = describe(cause)
          if (isAuthFailure(message)) rejected = true
          queue.push(this.explainModelError(modelKey(model), { kind: 'error', message }))
        }
      }

      const turn = (async () => {
        await attempt(prompt)
        // Once per turn: a provider that rejects a credential it was just
        // given is not going to be fixed by asking a third time.
        if (rejected && !options.signal.aborted) {
          const outcome = await this.signIn(runtime, model.provider, owned, options, { again: true })
          if (outcome === true) await attempt(prompt)
          else if (!options.signal.aborted) queue.push({ kind: 'error', message: outcome })
        }
      })().finally(() => queue.close())

      for await (const event of queue) yield event
      await turn

      yield { kind: 'done', runnerSessionId: session.sessionFile ?? sessionFile }
    } finally {
      options.signal.removeEventListener('abort', onAbort)
      unsubscribe()
      this.failApprovals(owned, 'The run ended before you answered')
      session.dispose()
    }
  }

  respondToApproval(approvalId: string, decision: ApprovalDecision): void {
    const pending = this.pending.get(approvalId)
    if (!pending) return
    this.pending.delete(approvalId)
    pending.resolve(decision)
  }

  private requestApproval(
    toolName: string,
    input: Record<string, unknown>,
    owned: Set<string>,
    raise: StartOptions['onApproval'],
  ): Promise<ApprovalDecision> {
    const questions = parseQuestions(input['questions'])
    return this.ask(
      {
        toolName,
        command: describeCommand(toolName, input),
        ...(questions !== null ? { questions } : {}),
      },
      owned,
      raise,
    )
  }

  /**
   * Raises one approval and waits for the answer.
   *
   * `withdraw` is for an approval that stops mattering before anyone answers
   * — a pasted-code prompt the browser callback beat: it is denied here and
   * taken off the banner, so nobody is left being asked a dead question.
   */
  private ask(
    approval: SignInApproval,
    owned: Set<string>,
    raise: StartOptions['onApproval'],
    withdraw?: { signal?: AbortSignal; onWithdrawn?: (id: string) => void },
  ): Promise<ApprovalDecision> {
    // Nobody to ask means nobody can say yes.
    if (!raise) return Promise.resolve({ approved: false, reason: 'No one is available to approve this' })
    const id = randomUUID()
    owned.add(id)

    return new Promise((resolve) => {
      this.pending.set(id, { resolve })
      raise({ kind: 'approval', id, ...approval })

      const signal = withdraw?.signal
      if (!signal) return
      const onAbort = (): void => {
        if (!this.pending.has(id)) return
        this.respondToApproval(id, { approved: false, reason: 'No longer needed' })
        owned.delete(id)
        withdraw.onWithdrawn?.(id)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * Signs a provider in from inside a turn, asking first.
   *
   * Resolves true once signed in, or to the reason it did not happen.
   */
  private async signIn(
    runtime: Awaited<ReturnType<PiSdk['ModelRuntime']['create']>>,
    providerId: string,
    owned: Set<string>,
    options: StartOptions,
    retry: { again?: boolean } = {},
  ): Promise<true | string> {
    const provider = runtime.getProvider(providerId)
    if (!provider) return `Pi does not know the provider "${providerId}"`

    const info = providerAuthInfo(provider)
    if (signInMethods(info).length === 0) {
      return `${provider.name} has no sign-in Roster can run — configure it for Pi (see \`pi auth login ${provider.id}\`)`
    }

    const ask = (approval: SignInApproval, signal?: AbortSignal) =>
      this.ask(approval, owned, options.onApproval, {
        ...(signal ? { signal } : {}),
        ...(options.onApprovalWithdrawn ? { onWithdrawn: options.onApprovalWithdrawn } : {}),
      })

    const method = await askToSignIn(info, ask, retry.again === true)
    if (method === null) return `${provider.name} is not signed in, so this model cannot run`

    // Shown, not awaited: a device code is something to read, and the login
    // finishing is what retires it.
    const shown = new Set<string>()
    const interaction = loginInteraction({
      signal: options.signal,
      openUrl: (url) => this.openUrl(url),
      ask,
      tell: (approval) => {
        void this.ask(approval, shown, options.onApproval)
      },
    })

    try {
      const result = await this.login(provider.id, method, interaction, options.signal)
      if (result.ok) return true
      return options.signal.aborted ? 'The run was stopped' : result.message
    } finally {
      this.failApprovals(shown, 'Signed in')
    }
  }

  /**
   * Pi's login for one provider, answered through `interaction`. Shared by a
   * turn's sign-in and the welcome card's, so both sign in the same way.
   */
  async login(
    providerId: string,
    method: SignInMethod,
    interaction: LoginInteraction,
    signal: AbortSignal,
  ): Promise<SignInResult> {
    // A fresh runtime, so a sign-in just finished is what the next read sees.
    const runtime = await this.runtime()
    const provider = runtime.getProvider(providerId)
    if (!provider) return { ok: false, message: `Pi does not know the provider "${providerId}"` }
    const info = providerAuthInfo(provider)

    try {
      const sdk = await this.load()
      const settings = sdk.SettingsManager.create(process.cwd(), sdk.getAgentDir())
      // Exactly the options the `pi auth login` CLI passes, and no more.
      // OpenAI registers a client per ChatGPT sign-in from the agent name it
      // is given; Pi's default is the one that flow is known to work with.
      // The device id is Pi's own stored one, so Roster and the CLI read as
      // one install.
      await runtime.login(provider.id, method === 'oauth' ? 'oauth' : 'api_key', interaction, {
        getDeviceId: () => settings.getOrCreateDeviceId(),
      })
      // A new sign-in may be a different account or plan: what it was
      // refused before says nothing about what it can use now.
      forgetProvider(provider.id)
      return { ok: true }
    } catch (cause) {
      return {
        ok: false,
        message: signal.aborted ? 'Sign-in was cancelled.' : explainSignInFailure(info, describe(cause)),
      }
    }
  }

  /** Every provider Pi knows that Roster can sign in to, with who is signed in. */
  async providers(): Promise<ProviderSummary[]> {
    const runtime = await this.runtime()
    const signedIn = new Set((await runtime.getAvailable()).map((model) => model.provider))
    return summarizeProviders(
      runtime.getProviders().map(providerAuthInfo),
      signedIn,
      (id) => runtime.isUsingSubscription(id),
    )
  }

  private failApprovals(ids: Set<string>, reason: string): void {
    for (const id of ids) this.respondToApproval(id, { approved: false, reason })
    ids.clear()
  }
}

/**
 * One of Roster's tools as a Pi tool.
 *
 * The definitions carry zod shapes; Pi wants JSON Schema, which is what the
 * Codex bridge already produced from the same shapes, so the arguments are
 * checked against the zod schema here before the handler sees them.
 */
export function toPiTool(definition: BuiltinToolDefinition) {
  const schema = z.object(definition.inputSchema as z.ZodRawShape)
  const parameters = z.toJSONSchema(schema) as Record<string, unknown>
  delete parameters['$schema']

  return {
    name: definition.name,
    label: definition.name,
    description: definition.description,
    parameters: parameters as never,
    async execute(_toolCallId: string, params: unknown) {
      const parsed = schema.safeParse(params ?? {})
      if (!parsed.success) {
        throw new Error(`invalid arguments for ${definition.name}: ${parsed.error.message}`)
      }
      const result = await definition.handler(parsed.data as never, {})
      const text = resultText(result)
      if (result.isError === true) throw new Error(text === '' ? `${definition.name} failed` : text)
      return { content: [{ type: 'text' as const, text }], details: {} }
    },
  }
}

/** A push-to-pull bridge: Pi delivers events by callback, the runner yields them. */
export class EventQueue<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiting: ((result: IteratorResult<T>) => void) | null = null
  private closed = false

  push(item: T): void {
    if (this.closed) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  close(): void {
    this.closed = true
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: undefined as never, done: true })
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item !== undefined) return Promise.resolve({ value: item, done: false })
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((resolve) => {
          this.waiting = resolve
        })
      },
    }
  }
}

/**
 * Whether a failure means the provider rejected the credential — a wrong or
 * revoked key, an expired login — as opposed to anything signing in again
 * would not fix (credits, rate limits, outages).
 */
export function isAuthFailure(message: string): boolean {
  return /\b401\b|unauthori[sz]ed|invalid[ _]api[ _]key|incorrect api key|invalid x-api-key|authentication (failed|error)|token (has )?expired|not signed in/i.test(
    message,
  )
}

function toRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}
