import type { IncomingMessage, ServerResponse } from 'node:http'
import { answer } from '../notion/loopbackCallback'
import type { CallbackListenerFactory } from '../notion/mcpClient'

/** Long enough to sign in to Notion from scratch; matches the desktop's window. */
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1_000

interface Attempt {
  path: string
  handle: (callbackUrl: string) => Promise<void>
  finish(cause?: Error): void
  answered: boolean
}

/**
 * The browser server's answer to Notion's redirect.
 *
 * The desktop listens on a loopback port of its own, per attempt. A server
 * has one origin that the browser can reach, so the redirect goes there
 * instead, and the one open attempt is the only route that answers it.
 */
export class OAuthRedirects {
  private attempt: Attempt | null = null

  constructor(private readonly origin: string) {}

  /** Passed to NotionMcpClient in place of the loopback listener. */
  readonly listen: CallbackListenerFactory = async (options) => {
    this.attempt?.finish()
    let settle: (cause?: Error) => void = () => undefined
    const done = new Promise<void>((resolve, reject) => {
      settle = (cause) => (cause ? reject(cause) : resolve())
    })
    let settled = false
    let timer: NodeJS.Timeout | undefined
    const current: Attempt = {
      path: options.path,
      handle: options.handle,
      answered: false,
      finish: (cause) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.attempt === current) this.attempt = null
        settle(cause)
      },
    }
    timer = setTimeout(
      () => current.finish(new Error('Notion sign-in timed out. Start again.')),
      Math.min(options.timeoutMs, SIGN_IN_TIMEOUT_MS),
    )
    timer.unref()
    this.attempt = current
    return {
      redirectUrl: `${this.origin}${options.path}`,
      done,
      close: () => current.finish(),
    }
  }

  /** True when the request was the redirect an open attempt is waiting for. */
  route(request: IncomingMessage, response: ServerResponse): boolean {
    const attempt = this.attempt
    if (!attempt || attempt.answered || request.method !== 'GET') return false
    if (new URL(request.url ?? '/', this.origin).pathname !== attempt.path) return false
    attempt.answered = true
    void answer(request, response, attempt.handle, `${this.origin}${attempt.path}`).then((cause) =>
      attempt.finish(cause),
    )
    return true
  }
}
