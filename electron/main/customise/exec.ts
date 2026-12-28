import { execFile } from 'node:child_process'
import { access, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { ProvisionDeps } from './provision'

/**
 * The real commands and disk behind provisioning. Kept apart from the steps
 * so the steps stay testable; this file is exercised by the copy itself.
 */
function run(file: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, maxBuffer: 16 * 1024 * 1024, env: process.env }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim().split('\n').slice(-5).join('\n')
        reject(new Error(detail || error.message))
        return
      }
      resolve(stdout)
    })
  })
}

export const realProvisionDeps: Omit<ProvisionDeps, 'takenPorts'> = {
  git: (args, cwd) => run('git', args, cwd),
  npm: (args, cwd) => run('npm', args, cwd).then(() => undefined),
  // Plain `node`, not process.execPath: packaged, that path is Roster itself,
  // and running a script through it would open another copy of the app. The
  // login PATH is adopted at launch, so `node` resolves wherever npm does.
  node: (args, cwd) => run('node', args, cwd).then(() => undefined),
  exists: (path) => access(path).then(() => true, () => false),
  mkdir: (path) => mkdir(path, { recursive: true }).then(() => undefined),
  remove: (path) => rm(path, { recursive: true, force: true }),
  isPortFree: (port) =>
    new Promise((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(false))
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
    }),
}
