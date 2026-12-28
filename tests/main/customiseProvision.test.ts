import { describe, expect, test } from 'vitest'
import { provisionCustomisation, type ProvisionDeps, type ProvisionInput } from '@main/customise/provision'
import { OFFICIAL_REPO_URL } from '@shared/customise'

/**
 * A fake machine. It records every command, and reports which paths exist, so
 * each step can be checked for order and for doing nothing when it is done.
 */
function fakeMachine(initial: { paths?: string[]; remotes?: string; branches?: string[] } = {}) {
  const paths = new Set(initial.paths ?? [])
  const branches = new Set(initial.branches ?? [])
  const calls: string[] = []
  let remotes = initial.remotes ?? ''
  const deps: ProvisionDeps = {
    async git(args, cwd) {
      calls.push(`git ${args.join(' ')}${cwd ? ` @${cwd}` : ''}`)
      const [cmd, ...rest] = args
      if (cmd === 'clone') {
        paths.add(rest[rest.length - 1]!)
        remotes = `remote.origin.url ${OFFICIAL_REPO_URL}\n`
        branches.add('main')
        return ''
      }
      if (cmd === 'config') return remotes
      if (cmd === 'rev-parse' && rest[0] === 'HEAD') return 'abc123\n'
      if (cmd === 'rev-parse' && rest[0] === '--verify') {
        const ref = rest[rest.length - 1]!.replace('refs/heads/', '')
        if (branches.has(ref)) return ref
        throw new Error('unknown ref')
      }
      if (cmd === 'switch' && rest[0] === '-c') branches.add(rest[1]!)
      if (cmd === 'remote' && rest[0] === 'rename') {
        remotes = remotes.replace(`remote.${rest[1]}.url`, `remote.${rest[2]}.url`)
      }
      if (cmd === 'remote' && rest[0] === 'add') remotes += `remote.${rest[1]}.url ${rest[2]}\n`
      return ''
    },
    async npm(args, cwd) {
      calls.push(`npm ${args.join(' ')} @${cwd}`)
    },
    async node(args, cwd) {
      calls.push(`node ${args.join(' ')} @${cwd}`)
      paths.add(`${cwd}/node_modules/electron/path.txt`)
    },
    async exists(path) {
      return paths.has(path)
    },
    async mkdir(path) {
      paths.add(path)
      calls.push(`mkdir ${path}`)
    },
    async remove(path) {
      paths.delete(path)
      calls.push(`rm ${path}`)
    },
    async isPortFree() {
      return true
    },
    takenPorts: () => [],
  }
  return { deps, calls, paths, branches, remotes: () => remotes }
}

const base: ProvisionInput = {
  name: 'mine',
  path: '/r/customisations/c1',
  home: '/r/customisations/c1/home',
  forkUrl: 'https://github.com/me/roster.git',
  baseSha: null,
  devPort: null,
}

describe('provisioning a copy', () => {
  test('clones main, sets remotes, creates the branch, installs, and picks a port', async () => {
    const m = fakeMachine()
    const steps: string[] = []

    const result = await provisionCustomisation(base, m.deps, (step) => steps.push(step))

    expect(m.calls).toEqual([
      'mkdir /r/customisations',
      `git clone --branch main ${OFFICIAL_REPO_URL} /r/customisations/c1`,
      'git rev-parse HEAD @/r/customisations/c1',
      'git config --get-regexp ^remote\\..*\\.url$ @/r/customisations/c1',
      'git remote rename origin upstream @/r/customisations/c1',
      'git remote add origin https://github.com/me/roster.git @/r/customisations/c1',
      'git rev-parse --verify --quiet refs/heads/customise/mine @/r/customisations/c1',
      'git switch -c customise/mine @/r/customisations/c1',
      'npm install @/r/customisations/c1',
      'node node_modules/electron/install.js @/r/customisations/c1',
      'mkdir /r/customisations/c1/home',
    ])
    expect(m.paths.has('/r/customisations/c1/home')).toBe(true)
    expect(result).toEqual({ baseSha: 'abc123', devPort: 5180 })
    expect(steps[0]).toMatch(/clon/i)
    expect(steps.at(-1)).toMatch(/port/i)
  })

  test('running it again on a finished copy does not clone, branch or re-fetch Electron', async () => {
    const m = fakeMachine({
      paths: ['/r/customisations/c1/.git', '/r/customisations/c1/node_modules/electron/path.txt', '/r/customisations/c1/home'],
      remotes: `remote.upstream.url ${OFFICIAL_REPO_URL}\nremote.origin.url https://github.com/me/roster.git\n`,
      branches: ['customise/mine'],
    })

    const result = await provisionCustomisation(
      { ...base, baseSha: 'deadbeef', devPort: 5183 },
      m.deps,
      () => {},
    )

    expect(m.calls.some((c) => c.startsWith('git clone'))).toBe(false)
    expect(m.calls.some((c) => c.includes('install.js'))).toBe(false)
    expect(m.calls.some((c) => c.startsWith('git remote'))).toBe(false)
    expect(m.calls.some((c) => c.startsWith('git switch -c'))).toBe(false)
    expect(m.calls).toContain('npm install @/r/customisations/c1')
    expect(result).toEqual({ baseSha: 'deadbeef', devPort: 5183 })
  })

  test('an existing branch is switched to, not recreated', async () => {
    const m = fakeMachine({ paths: ['/r/customisations/c1/.git'], remotes: `remote.origin.url ${OFFICIAL_REPO_URL}\n`, branches: ['customise/mine'] })

    await provisionCustomisation(base, m.deps, () => {})

    expect(m.calls).toContain('git switch customise/mine @/r/customisations/c1')
    expect(m.calls.some((c) => c.startsWith('git switch -c'))).toBe(false)
  })

  test('a half-made directory from a failed clone is cleared before cloning again', async () => {
    const m = fakeMachine({ paths: ['/r/customisations/c1'] })

    await provisionCustomisation(base, m.deps, () => {})

    const removed = m.calls.indexOf('rm /r/customisations/c1')
    expect(removed).toBeGreaterThan(-1)
    expect(removed).toBeLessThan(m.calls.findIndex((c) => c.startsWith('git clone')))
  })

  test('without a fork the copy has no origin of its own', async () => {
    const m = fakeMachine()

    await provisionCustomisation({ ...base, forkUrl: null }, m.deps, () => {})

    expect(m.calls.some((c) => c.includes('remote add origin'))).toBe(false)
    expect(m.calls).toContain('git remote rename origin upstream @/r/customisations/c1')
  })

  test('the Electron binary is fetched only when it is missing', async () => {
    const m = fakeMachine()
    await provisionCustomisation(base, m.deps, () => {})
    expect(m.calls.filter((c) => c.includes('install.js'))).toHaveLength(1)
  })

  test('a port already chosen is kept, and a new one skips ports other copies hold', async () => {
    const m = fakeMachine()
    m.deps.takenPorts = () => [5180, 5181]

    const fresh = await provisionCustomisation(base, m.deps, () => {})
    expect(fresh.devPort).toBe(5182)

    const kept = await provisionCustomisation({ ...base, devPort: 5190 }, m.deps, () => {})
    expect(kept.devPort).toBe(5190)
  })
})
