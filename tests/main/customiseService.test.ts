import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { openDatabase, type Db } from '@main/db'
import { CustomiseService } from '@main/customise/service'
import type { ProvisionDeps } from '@main/customise/provision'
import { CustomisationStore } from '@main/store/customisations'
import { OFFICIAL_REPO_URL } from '@shared/customise'
import type { Customisation } from '@shared/types'

let db: Db
let broadcasts: Customisation[][]
let deps: ProvisionDeps
let failNpm: string | null

/** A machine where every command works unless a test asks otherwise. */
function machine(): ProvisionDeps {
  const paths = new Set<string>()
  let remotes = ''
  const branches = new Set<string>()
  return {
    async git(args) {
      const [cmd, ...rest] = args
      if (cmd === 'clone') {
        paths.add(`${rest[rest.length - 1]}/.git`)
        remotes = `remote.origin.url ${OFFICIAL_REPO_URL}\n`
        return ''
      }
      if (cmd === 'config') return remotes
      if (cmd === 'rev-parse' && rest[0] === 'HEAD') return 'cafe01\n'
      if (cmd === 'rev-parse') throw new Error('no branch yet')
      if (cmd === 'switch') branches.add(rest[1]!)
      if (cmd === 'remote' && rest[0] === 'rename') remotes = `remote.${rest[2]}.url ${OFFICIAL_REPO_URL}\n`
      if (cmd === 'remote' && rest[0] === 'add') remotes += `remote.${rest[1]}.url ${rest[2]}\n`
      return ''
    },
    async npm() {
      if (failNpm) throw new Error(failNpm)
    },
    async node(_args, cwd) {
      // Electron's install writes path.txt; the service only needs it to exist after.
      void cwd
    },
    async exists() {
      return false
    },
    async mkdir() {},
    async remove() {},
    async isPortFree() {
      return true
    },
    takenPorts: () => [],
  }
}

function service(): CustomiseService {
  return new CustomiseService({
    store: new CustomisationStore(db),
    root: '/r/customisations',
    deps,
    emit: (copies) => broadcasts.push(copies),
    now: () => 1000,
    newId: (() => {
      let n = 0
      return () => `copy${++n}`
    })(),
  })
}

beforeEach(() => {
  db = openDatabase(':memory:')
  broadcasts = []
  failNpm = null
  deps = machine()
})

afterEach(() => db.close())

describe('creating a copy', () => {
  test('refuses without the acknowledgement, and nothing is recorded', () => {
    const s = service()

    expect(() => s.create({ name: 'mine', forkUrl: null, acknowledged: false })).toThrow(/acknowledge/i)
    expect(new CustomisationStore(db).findAll()).toEqual([])
  })

  test('refuses a bad name, and a name already in use', async () => {
    const s = service()

    expect(() => s.create({ name: 'Bad Name', forkUrl: null, acknowledged: true })).toThrow(/lowercase/)
    const first = s.create({ name: 'mine', forkUrl: null, acknowledged: true })
    await s.settle(first.id)
    expect(() => s.create({ name: 'mine', forkUrl: null, acknowledged: true })).toThrow(/already/)
  })

  test('the record is written at once, as provisioning, with the acknowledgement time', async () => {
    const s = service()
    const copy = s.create({ name: 'mine', forkUrl: 'https://github.com/me/roster.git', acknowledged: true })
    await s.settle(copy.id)

    expect(copy).toMatchObject({
      id: 'copy1',
      name: 'mine',
      path: '/r/customisations/copy1',
      home: '/r/customisations/copy1/home',
      forkUrl: 'https://github.com/me/roster.git',
      status: 'provisioning',
      acknowledgedAt: 1000,
      createdAt: 1000,
    })
  })

  test('provisioning runs to ready and records the base commit and port', async () => {
    const s = service()
    const created = s.create({ name: 'mine', forkUrl: null, acknowledged: true })

    await s.settle(created.id)

    const [done] = new CustomisationStore(db).findAll()
    expect(done).toMatchObject({ status: 'ready', baseSha: 'cafe01', devPort: 5180, lastError: null })
  })

  test('progress is broadcast while it runs, and the step is shown on the copy', async () => {
    const s = service()
    const created = s.create({ name: 'mine', forkUrl: null, acknowledged: true })

    expect(broadcasts.some((list) => list[0]?.step?.match(/clon/i))).toBe(true)
    await s.settle(created.id)
    expect(broadcasts.at(-1)?.[0]).toMatchObject({ status: 'ready', step: null })
  })
})

describe('failure and retry', () => {
  test('a failed step is recorded with its message, and the copy is marked failed', async () => {
    failNpm = 'npm ERR! network down'
    const s = service()
    const created = s.create({ name: 'mine', forkUrl: null, acknowledged: true })

    await s.settle(created.id)

    expect(s.list()[0]).toMatchObject({ status: 'failed', lastError: 'npm ERR! network down', step: null })
  })

  test('a failed copy can be retried, and the retry reuses what already exists', async () => {
    failNpm = 'offline'
    const s = service()
    const created = s.create({ name: 'mine', forkUrl: null, acknowledged: true })
    await s.settle(created.id)

    failNpm = null
    s.retry(created.id)
    await s.settle(created.id)

    expect(s.list()[0]).toMatchObject({ status: 'ready', lastError: null, devPort: 5180 })
  })

  test('a ready copy cannot be retried', async () => {
    const s = service()
    const created = s.create({ name: 'mine', forkUrl: null, acknowledged: true })
    await s.settle(created.id)

    expect(() => s.retry(created.id)).toThrow(/cannot start/)
  })

  test('a copy left provisioning when the app closed is marked failed on launch', () => {
    const store = new CustomisationStore(db)
    store.insert({
      id: 'stuck',
      name: 'stuck',
      path: '/r/customisations/stuck',
      forkUrl: null,
      home: '/r/customisations/stuck/home',
      acknowledgedAt: 1,
      createdAt: 1,
    })

    service().recoverInterrupted()

    expect(store.findById('stuck')).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/closed/i) })
  })
})

describe('ports', () => {
  test('a second copy takes the next free port, not the first copy\'s', async () => {
    const s = service()
    const first = s.create({ name: 'one', forkUrl: null, acknowledged: true })
    await s.settle(first.id)
    const second = s.create({ name: 'two', forkUrl: null, acknowledged: true })
    await s.settle(second.id)

    expect(s.list().find((c) => c.name === 'two')?.devPort).toBe(5181)
  })
})
