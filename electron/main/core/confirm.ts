import { randomUUID } from 'node:crypto'
import type { ConfirmPort, ConfirmRequest } from './ports'

export interface DestructiveAction {
  name: string
  detail: string
  /** Defaults to Delete. Removing a link, not a file, says Remove. */
  verb?: string
}

/**
 * Asks before destroying something. Cancel is the default, so dismissing the
 * prompt never deletes anything.
 *
 * The question is asked by the core, not by each caller, so every destructive
 * action reads the same way in every shell.
 */
export function confirmDestructive(port: ConfirmPort, action: DestructiveAction): Promise<boolean> {
  const verb = action.verb ?? 'Delete'
  const request: ConfirmRequest = {
    message: `${verb} "${action.name}"?`,
    detail: action.detail,
    confirmLabel: verb,
  }
  return port.confirm(request)
}

export interface PendingConfirmationsOptions {
  now?: () => number
  ttlMs?: number
  newToken?: () => string
}

/**
 * Confirmation tokens for a shell that cannot hold the question open.
 *
 * A browser client is asked, gets a token back, and resends the action with
 * it. The server then checks the token here, so the guarantee does not depend
 * on the client having shown the prompt. A token is:
 * - single-use: it is spent by the first redemption, right or wrong;
 * - bound to one action: it confirms only the message it was issued for;
 * - short-lived: it expires after `ttlMs`.
 */
export class PendingConfirmations {
  private readonly open = new Map<string, { message: string; expiresAt: number }>()
  private readonly now: () => number
  private readonly ttlMs: number
  private readonly newToken: () => string

  constructor(options: PendingConfirmationsOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.ttlMs ?? 5 * 60_000
    this.newToken = options.newToken ?? (() => randomUUID())
  }

  issue(request: ConfirmRequest): { token: string; expiresAt: number } {
    this.sweep()
    const token = this.newToken()
    const expiresAt = this.now() + this.ttlMs
    this.open.set(token, { message: request.message, expiresAt })
    return { token, expiresAt }
  }

  /** True only for an unspent, in-date token issued for this same message. */
  redeem(token: string, message: string): boolean {
    const entry = this.open.get(token)
    this.open.delete(token)
    if (!entry) return false
    return entry.message === message && this.now() <= entry.expiresAt
  }

  private sweep(): void {
    const now = this.now()
    for (const [token, entry] of this.open) {
      if (entry.expiresAt < now) this.open.delete(token)
    }
  }
}
