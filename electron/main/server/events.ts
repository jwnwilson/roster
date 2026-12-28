import { WebSocket } from 'ws'
import type { EventSink } from '../core/ports'

/** One frame on the events socket: the same channel names the desktop broadcasts on. */
export interface EventFrame {
  channel: string
  payload: unknown
}

/** A message a browser sends over the socket. Only fire-and-forget methods may be sent this way. */
export interface SocketCall {
  channel: string
  args: unknown[]
}

/**
 * Every browser tab holds one WebSocket. Broadcasts go to all of them, as the
 * desktop sends every event to every window; the client filters what it needs.
 */
export class EventHub implements EventSink {
  private readonly sockets = new Set<WebSocket>()

  get size(): number {
    return this.sockets.size
  }

  broadcast(channel: string, payload: unknown): void {
    if (this.sockets.size === 0) return
    const frame = JSON.stringify({ channel, payload } satisfies EventFrame)
    for (const socket of this.sockets) {
      if (socket.readyState === WebSocket.OPEN) socket.send(frame)
    }
  }

  /**
   * Registers a tab. Its messages are handed to `onCall` one at a time, in the
   * order they arrived, so keystrokes and resizes reach the terminal in order.
   */
  attach(socket: WebSocket, onCall: (call: SocketCall) => void): void {
    this.sockets.add(socket)
    socket.on('message', (raw) => {
      const call = parseCall(raw.toString())
      if (call) onCall(call)
    })
    socket.on('close', () => this.sockets.delete(socket))
  }

  closeAll(): void {
    for (const socket of this.sockets) socket.close()
    this.sockets.clear()
  }
}

function parseCall(text: string): SocketCall | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return null
    const { channel, args } = parsed as Record<string, unknown>
    if (typeof channel !== 'string') return null
    return { channel, args: Array.isArray(args) ? args : [] }
  } catch {
    return null
  }
}
