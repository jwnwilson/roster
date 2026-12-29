/**
 * The rules for a customised copy of Roster, kept free of Electron and of I/O
 * so the main process and the tests read the same answers.
 *
 * Plan 1f098a: a copy is a clone of the official repository's `main`, on its
 * own branch, with its own data directory and dev port. Its updater is off.
 */

/** The official repository. Every copy is cloned from it and syncs from it. */
export const OFFICIAL_REPO_URL = 'https://github.com/jwnwilson/roster.git'

/** The ports a copy may take for its renderer dev server. */
export const COPY_PORT_RANGE = { from: 5180, to: 5279 } as const

export const COPY_STATUSES = ['provisioning', 'ready', 'failed'] as const
export type CopyStatus = (typeof COPY_STATUSES)[number]

/** What the user gives when they create a copy. */
export interface NewCustomisationInput {
  name: string
  /** Optional. The user's fork, which becomes `origin`. */
  forkUrl: string | null
  /** Must be `true`. Nothing is cloned or installed without it. */
  acknowledged: boolean
}

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/
const NAME_MAX = 40

/** Null when the name is usable. Used for the hint and the gate alike. */
export function validateCopyName(name: string): string | null {
  const trimmed = name.trim()
  if (trimmed === '') return 'Give the copy a name.'
  if (trimmed.length > NAME_MAX) return `Keep the name to ${NAME_MAX} characters or fewer.`
  if (!NAME_PATTERN.test(trimmed)) {
    return 'Use lowercase letters, numbers and hyphens, starting with a letter or number.'
  }
  return null
}

/** Null when there is no fork (it is optional) or it looks like a git remote. */
export function validateForkUrl(url: string | null): string | null {
  if (url === null || url.trim() === '') return null
  const trimmed = url.trim()
  // Credentials in the URL would be stored in the record, shown in the UI and
  // written to .git/config, so an https URL with userinfo is refused.
  const hasCredentials = /^https:\/\/[^/\s]*@/.test(trimmed)
  const ok = !hasCredentials && /^(https:\/\/|ssh:\/\/|git@[^:\s]+:)\S+$/.test(trimmed)
  return ok ? null : 'The fork URL must be an https, ssh or git@ address, without a password or token in it.'
}

/**
 * The consent gate. Returns the reason creation is refused, or null when it
 * may go ahead. Refusing here, not in the form, means a caller that skips the
 * form still cannot clone without the acknowledgement.
 */
export function canCreate(input: NewCustomisationInput): string | null {
  if (input.acknowledged !== true) {
    return 'Tick the box to acknowledge that this copy will not receive official updates.'
  }
  return validateCopyName(input.name) ?? validateForkUrl(input.forkUrl)
}

export class InvalidTransitionError extends Error {
  constructor(from: CopyStatus, event: CopyEvent) {
    super(`a copy that is ${from} cannot ${event}`)
    this.name = 'InvalidTransitionError'
  }
}

export type CopyEvent = 'start' | 'succeed' | 'fail'

const TRANSITIONS: Record<CopyStatus, Partial<Record<CopyEvent, CopyStatus>>> = {
  provisioning: { succeed: 'ready', fail: 'failed' },
  failed: { start: 'provisioning' },
  ready: {},
}

/** The only legal moves. Anything else throws rather than guessing. */
export function nextStatus(from: CopyStatus, event: CopyEvent): CopyStatus {
  const next = TRANSITIONS[from][event]
  if (next === undefined) throw new InvalidTransitionError(from, event)
  return next
}

export interface RemoteUrls {
  origin?: string
  upstream?: string
  [name: string]: string | undefined
}

export type RemoteOp =
  | { type: 'rename'; from: string; to: string }
  | { type: 'add'; name: string; url: string }
  | { type: 'set-url'; name: string; url: string }

/**
 * Reads `git config --get-regexp '^remote\..*\.url$'` output into a map.
 * Empty output means no remotes.
 */
export function parseRemoteUrls(output: string): RemoteUrls {
  const urls: RemoteUrls = {}
  for (const line of output.split('\n')) {
    const match = /^remote\.(\S+)\.url\s+(.+)$/.exec(line.trim())
    if (match) urls[match[1]!] = match[2]!.trim()
  }
  return urls
}

/**
 * The remote operations that bring a copy's remotes to the wanted shape.
 *
 * A clone names the official repository `origin`. It is renamed to `upstream`
 * so `origin` is free for the user's fork. Each step reads the state the
 * previous step leaves, so running this on a configured copy returns no
 * operations, which is what makes remote setup safe to retry.
 */
export function planRemotes(
  current: RemoteUrls,
  want: { upstream: string; fork: string | null },
): RemoteOp[] {
  const ops: RemoteOp[] = []
  const remotes: RemoteUrls = { ...current }

  if (remotes.upstream === undefined) {
    if (remotes.origin === want.upstream) {
      ops.push({ type: 'rename', from: 'origin', to: 'upstream' })
      remotes.upstream = remotes.origin
      delete remotes.origin
    } else {
      ops.push({ type: 'add', name: 'upstream', url: want.upstream })
      remotes.upstream = want.upstream
    }
  } else if (remotes.upstream !== want.upstream) {
    ops.push({ type: 'set-url', name: 'upstream', url: want.upstream })
    remotes.upstream = want.upstream
  }

  if (want.fork !== null) {
    if (remotes.origin === undefined) {
      ops.push({ type: 'add', name: 'origin', url: want.fork })
    } else if (remotes.origin !== want.fork) {
      ops.push({ type: 'set-url', name: 'origin', url: want.fork })
    }
  }

  return ops
}

/**
 * The first port in the copy range that no other copy holds and that is
 * free on this machine. `isFree` is injected so the search can be tested.
 */
export async function pickFreePort(
  taken: readonly number[],
  isFree: (port: number) => Promise<boolean>,
  range: { from: number; to: number } = COPY_PORT_RANGE,
): Promise<number> {
  for (let port = range.from; port <= range.to; port += 1) {
    if (taken.includes(port)) continue
    if (await isFree(port)) return port
  }
  throw new Error(`no free dev port between ${range.from} and ${range.to}`)
}

/**
 * The environment a copy's dev process starts with. The official app never
 * sets ROSTER_CUSTOMISED, so this is the only place it is written.
 */
export function customisationEnv(copy: { home: string; devPort: number }): Record<string, string> {
  return {
    ROSTER_CUSTOMISED: '1',
    ROSTER_HOME: copy.home,
    ROSTER_DEV_PORT: String(copy.devPort),
  }
}

/** The branch a copy works on. */
export function copyBranch(name: string): string {
  return `customise/${name}`
}
