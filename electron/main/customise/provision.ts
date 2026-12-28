import { dirname, join } from 'node:path'
import { OFFICIAL_REPO_URL, parseRemoteUrls, pickFreePort, planRemotes, type RemoteOp } from '../../../shared/customise'

/**
 * The commands and filesystem a copy's provisioning uses, injected so the
 * steps can be tested without git, npm or a real disk.
 */
export interface ProvisionDeps {
  /** Resolves stdout. Rejects, with stderr in the message, on a non-zero exit. */
  git(args: string[], cwd?: string): Promise<string>
  npm(args: string[], cwd: string): Promise<void>
  node(args: string[], cwd: string): Promise<void>
  exists(path: string): Promise<boolean>
  mkdir(path: string): Promise<void>
  remove(path: string): Promise<void>
  isPortFree(port: number): Promise<boolean>
  /** Ports other copies already hold. */
  takenPorts(): number[]
}

export interface ProvisionInput {
  name: string
  path: string
  home: string
  forkUrl: string | null
  /** Set once the clone exists; kept so a retry does not record a later commit. */
  baseSha: string | null
  /** Set once chosen; kept so a copy keeps its port across retries. */
  devPort: number | null
}

export interface ProvisionResult {
  baseSha: string
  devPort: number
}

/**
 * Brings a copy to a runnable state. Every step checks what is already done
 * and skips it, so running this again after a failure picks up where it left
 * off rather than cloning twice.
 */
export async function provisionCustomisation(
  input: ProvisionInput,
  deps: ProvisionDeps,
  onStep: (step: string) => void,
): Promise<ProvisionResult> {
  onStep('Cloning Roster')
  await deps.mkdir(dirname(input.path))
  if (!(await deps.exists(join(input.path, '.git')))) {
    // A directory without .git is left by a clone that failed part way. Git
    // refuses to clone into a non-empty directory, so clear it first.
    if (await deps.exists(input.path)) await deps.remove(input.path)
    await deps.git(['clone', '--branch', 'main', OFFICIAL_REPO_URL, input.path])
  }

  const baseSha = input.baseSha ?? (await deps.git(['rev-parse', 'HEAD'], input.path)).trim()

  onStep('Setting remotes')
  const current = parseRemoteUrls(
    await deps.git(['config', '--get-regexp', '^remote\\..*\\.url$'], input.path).catch(() => ''),
  )
  const ops = planRemotes(current, { upstream: OFFICIAL_REPO_URL, fork: input.forkUrl })
  for (const op of ops) await deps.git(remoteArgs(op), input.path)

  onStep('Creating the branch')
  const branch = `customise/${input.name}`
  const hasBranch = await deps
    .git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], input.path)
    .then(() => true, () => false)
  await deps.git(hasBranch ? ['switch', branch] : ['switch', '-c', branch], input.path)

  onStep('Installing dependencies')
  await deps.npm(['install'], input.path)

  // npm install does not always fetch the Electron binary in a fresh clone
  // (plan 1f098a, phase 1). Its marker file is what Electron itself checks.
  onStep('Fetching the Electron binary')
  if (!(await deps.exists(join(input.path, 'node_modules', 'electron', 'path.txt')))) {
    await deps.node(['node_modules/electron/install.js'], input.path)
  }

  await deps.mkdir(input.home)

  onStep('Choosing a dev port')
  const devPort =
    input.devPort ?? (await pickFreePort(deps.takenPorts(), (port) => deps.isPortFree(port)))

  return { baseSha, devPort }
}

function remoteArgs(op: RemoteOp): string[] {
  switch (op.type) {
    case 'rename':
      return ['remote', 'rename', op.from, op.to]
    case 'add':
      return ['remote', 'add', op.name, op.url]
    case 'set-url':
      return ['remote', 'set-url', op.name, op.url]
  }
}
