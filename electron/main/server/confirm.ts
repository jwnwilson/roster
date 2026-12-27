import { PendingConfirmations } from '../core/confirm'
import type { ConfirmPort, ConfirmRequest } from '../core/ports'

/** What the browser must show before it may resend the call. */
export interface ConfirmationPrompt {
  token: string
  expiresAt: number
  message: string
  detail: string
  confirmLabel: string
}

/**
 * Thrown from inside a method when the person has to be asked first. Nothing
 * has been changed yet: a destructive method always confirms before it acts.
 */
export class ConfirmationRequired extends Error {
  constructor(readonly prompt: ConfirmationPrompt) {
    super(`confirmation required: ${prompt.message}`)
  }
}

/**
 * The browser's ConfirmPort. A call that carries no valid token is asked: it is
 * given a token and stops. The client shows the question and, on Delete,
 * resends the same call with that token, which the port redeems as a yes. A
 * token is single-use, bound to the exact message, and expires.
 *
 * Cancel never resends, so nothing is removed, and an unspent token is swept.
 */
export function webConfirm(confirmations: PendingConfirmations, presented: string | undefined): ConfirmPort {
  return {
    async confirm(request: ConfirmRequest): Promise<boolean> {
      if (presented !== undefined && confirmations.redeem(presented, request.message)) return true
      const issued = confirmations.issue(request)
      throw new ConfirmationRequired({
        token: issued.token,
        expiresAt: issued.expiresAt,
        message: request.message,
        detail: request.detail,
        confirmLabel: request.confirmLabel,
      })
    },
  }
}
