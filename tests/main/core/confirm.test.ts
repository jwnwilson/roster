import { describe, expect, it } from 'vitest'
import { confirmDestructive, PendingConfirmations } from '@main/core/confirm'
import type { ConfirmPort, ConfirmRequest } from '@main/core/ports'

function recordingPort(answer: boolean): ConfirmPort & { asked: ConfirmRequest[] } {
  const asked: ConfirmRequest[] = []
  return {
    asked,
    confirm: async (request) => {
      asked.push(request)
      return answer
    },
  }
}

describe('confirmDestructive', () => {
  it('asks with the same wording and default verb the desktop dialog always used', async () => {
    const port = recordingPort(true)
    await confirmDestructive(port, { name: 'Roadmap', detail: 'Gone for good.' })

    expect(port.asked).toEqual([
      { message: 'Delete "Roadmap"?', detail: 'Gone for good.', confirmLabel: 'Delete' },
    ])
  })

  it('uses the given verb in both the question and the button', async () => {
    const port = recordingPort(true)
    await confirmDestructive(port, { name: 'shared.md', detail: 'Only the link.', verb: 'Remove' })

    expect(port.asked[0]).toEqual({
      message: 'Remove "shared.md"?',
      detail: 'Only the link.',
      confirmLabel: 'Remove',
    })
  })

  it('resolves to whatever the port answers', async () => {
    await expect(confirmDestructive(recordingPort(true), { name: 'a', detail: '' })).resolves.toBe(true)
    await expect(confirmDestructive(recordingPort(false), { name: 'a', detail: '' })).resolves.toBe(false)
  })
})

describe('PendingConfirmations', () => {
  const request: ConfirmRequest = { message: 'Delete "Roadmap"?', detail: '', confirmLabel: 'Delete' }

  function store(start = 1_000, ttlMs = 60_000) {
    let now = start
    let next = 0
    const pending = new PendingConfirmations({
      now: () => now,
      ttlMs,
      newToken: () => `token-${++next}`,
    })
    return { pending, advance: (ms: number) => { now += ms } }
  }

  it('issues a token that redeems once for the action it was issued for', () => {
    const { pending } = store()
    const { token } = pending.issue(request)

    expect(pending.redeem(token, request.message)).toBe(true)
    expect(pending.redeem(token, request.message)).toBe(false)
  })

  it('refuses a token presented for a different action', () => {
    const { pending } = store()
    const { token } = pending.issue(request)

    expect(pending.redeem(token, 'Delete "Another project"?')).toBe(false)
    // A refused redemption still spends the token: it cannot be retried.
    expect(pending.redeem(token, request.message)).toBe(false)
  })

  it('refuses a token that has expired', () => {
    const { pending, advance } = store(1_000, 60_000)
    const { token } = pending.issue(request)

    advance(60_001)
    expect(pending.redeem(token, request.message)).toBe(false)
  })

  it('accepts a token redeemed just inside its lifetime', () => {
    const { pending, advance } = store(1_000, 60_000)
    const { token } = pending.issue(request)

    advance(60_000)
    expect(pending.redeem(token, request.message)).toBe(true)
  })

  it('refuses a token it never issued', () => {
    const { pending } = store()
    expect(pending.redeem('made-up', request.message)).toBe(false)
  })

  it('reports when a token expires so a client can show a countdown', () => {
    const { pending } = store(1_000, 60_000)
    expect(pending.issue(request).expiresAt).toBe(61_000)
  })
})
