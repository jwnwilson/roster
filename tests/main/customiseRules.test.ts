import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { shouldCheckForUpdatesOnLaunch } from '@main/update/updater'
import {
  canCreate,
  customisationEnv,
  InvalidTransitionError,
  nextStatus,
  OFFICIAL_REPO_URL,
  parseRemoteUrls,
  pickFreePort,
  planRemotes,
  validateCopyName,
  validateForkUrl,
} from '@shared/customise'

describe('consent gate', () => {
  test('nothing can be created without the acknowledgement ticked', () => {
    expect(canCreate({ name: 'mine', forkUrl: null, acknowledged: false })).toMatch(/acknowledge/i)
    expect(canCreate({ name: 'mine', forkUrl: null, acknowledged: true })).toBeNull()
  })

  test('a name is required and must suit a branch and a folder', () => {
    expect(validateCopyName('')).toMatch(/name/i)
    expect(validateCopyName('   ')).toMatch(/name/i)
    expect(validateCopyName('My Copy')).toMatch(/lowercase letters, numbers and hyphens/)
    expect(validateCopyName('-leading')).toMatch(/lowercase letters, numbers and hyphens/)
    expect(validateCopyName('a'.repeat(41))).toMatch(/40 characters/)
    expect(validateCopyName('my-copy-2')).toBeNull()
  })

  test('an optional fork URL must look like a git remote when given', () => {
    expect(validateForkUrl(null)).toBeNull()
    expect(validateForkUrl('https://github.com/me/roster.git')).toBeNull()
    expect(validateForkUrl('git@github.com:me/roster.git')).toBeNull()
    expect(validateForkUrl('ssh://git@host/me/roster.git')).toBeNull()
    expect(validateForkUrl('not a url')).toMatch(/fork URL/)
    expect(canCreate({ name: 'mine', forkUrl: 'nope', acknowledged: true })).toMatch(/fork URL/)
  })

  test('a fork URL with credentials in it is refused, so a token never reaches the record or .git/config', () => {
    expect(validateForkUrl('https://user:ghp_secret@github.com/me/roster.git')).toMatch(/fork URL/)
    expect(validateForkUrl('https://ghp_secret@github.com/me/roster.git')).toMatch(/fork URL/)
    expect(canCreate({ name: 'mine', forkUrl: 'https://u:t@h/r.git', acknowledged: true })).toMatch(/fork URL/)
  })

  test('a copy\'s home directory is git-ignored, so its data is never committed', () => {
    const ignore = readFileSync(join(__dirname, '../../.gitignore'), 'utf8')
    expect(ignore.split('\n')).toContain('/home/')
  })
})

describe('state machine', () => {
  test('a copy moves from provisioning to ready', () => {
    expect(nextStatus('provisioning', 'succeed')).toBe('ready')
  })

  test('a failed copy can be tried again, and a provisioning failure is recorded', () => {
    expect(nextStatus('provisioning', 'fail')).toBe('failed')
    expect(nextStatus('failed', 'start')).toBe('provisioning')
  })

  test('a ready copy never goes back to provisioning', () => {
    expect(() => nextStatus('ready', 'start')).toThrow(InvalidTransitionError)
    expect(() => nextStatus('ready', 'fail')).toThrow(InvalidTransitionError)
  })

  test('a failed copy cannot be marked ready without running again', () => {
    expect(() => nextStatus('failed', 'succeed')).toThrow(InvalidTransitionError)
  })
})

describe('remote setup', () => {
  test('a fresh clone is renamed so its origin becomes upstream, then the fork is origin', () => {
    const ops = planRemotes(
      { origin: OFFICIAL_REPO_URL },
      { upstream: OFFICIAL_REPO_URL, fork: 'https://github.com/me/roster.git' },
    )

    expect(ops).toEqual([
      { type: 'rename', from: 'origin', to: 'upstream' },
      { type: 'add', name: 'origin', url: 'https://github.com/me/roster.git' },
    ])
  })

  test('without a fork, the official repository stays as upstream and no origin is added', () => {
    const ops = planRemotes({ origin: OFFICIAL_REPO_URL }, { upstream: OFFICIAL_REPO_URL, fork: null })

    expect(ops).toEqual([{ type: 'rename', from: 'origin', to: 'upstream' }])
  })

  test('running it again on a configured copy changes nothing', () => {
    const fork = 'https://github.com/me/roster.git'
    const ops = planRemotes(
      { upstream: OFFICIAL_REPO_URL, origin: fork },
      { upstream: OFFICIAL_REPO_URL, fork },
    )

    expect(ops).toEqual([])
  })

  test('a fork URL changed since creation updates origin rather than adding a second remote', () => {
    const ops = planRemotes(
      { upstream: OFFICIAL_REPO_URL, origin: 'https://github.com/old/roster.git' },
      { upstream: OFFICIAL_REPO_URL, fork: 'https://github.com/me/roster.git' },
    )

    expect(ops).toEqual([
      { type: 'set-url', name: 'origin', url: 'https://github.com/me/roster.git' },
    ])
  })

  test('upstream is pointed back at the official repository if it has drifted', () => {
    const ops = planRemotes({ upstream: 'https://example.com/other.git' }, { upstream: OFFICIAL_REPO_URL, fork: null })

    expect(ops).toEqual([{ type: 'set-url', name: 'upstream', url: OFFICIAL_REPO_URL }])
  })

  test('parses git config output into remote urls', () => {
    const out = 'remote.origin.url https://github.com/me/roster.git\nremote.upstream.url https://github.com/jwnwilson/roster.git\n'

    expect(parseRemoteUrls(out)).toEqual({
      origin: 'https://github.com/me/roster.git',
      upstream: 'https://github.com/jwnwilson/roster.git',
    })
    expect(parseRemoteUrls('')).toEqual({})
  })
})

describe('port selection', () => {
  test('takes the first free port in the range, skipping ports other copies hold', async () => {
    const free = new Set([5181, 5182])
    const port = await pickFreePort([5180], async (p) => free.has(p))

    expect(port).toBe(5181)
  })

  test('skips a port that is taken by something outside Roster', async () => {
    const port = await pickFreePort([], async (p) => p !== 5180)

    expect(port).toBe(5181)
  })

  test('fails loudly when the whole range is in use', async () => {
    await expect(pickFreePort([], async () => false)).rejects.toThrow(/no free dev port/i)
  })
})

describe('environment of a copy', () => {
  test('sets the customised flag, its own home and its own port', () => {
    expect(customisationEnv({ home: '/r/c/home', devPort: 5181 })).toEqual({
      ROSTER_CUSTOMISED: '1',
      ROSTER_HOME: '/r/c/home',
      ROSTER_DEV_PORT: '5181',
    })
  })

  test("the flag a copy is started with turns its updater off, which is the official app's gap", () => {
    const { ROSTER_CUSTOMISED } = customisationEnv({ home: '/r/c/home', devPort: 5181 })

    expect(shouldCheckForUpdatesOnLaunch(true, undefined, ROSTER_CUSTOMISED)).toBe(false)
  })
})
