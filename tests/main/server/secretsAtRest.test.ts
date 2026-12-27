import { createServer } from 'node:net'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { startRosterServer, type RunningRosterServer } from '@main/server/start'

/**
 * The agent keys come from the Secret as environment variables. The server
 * must not copy them onto the volume, so a run that lists runners and agents
 * leaves no trace of the key anywhere under ROSTER_HOME.
 */

const MARKER = 'sk-ant-MARKER-never-on-the-volume-7d3f'
const saved: Record<string, string | undefined> = {}
let home: string
let renderer: string
let running: RunningRosterServer | null = null
let port: number

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: chosen } = probe.address() as { port: number }
      probe.close(() => resolve(chosen))
    })
  })
}

async function everyFile(dir: string): Promise<string[]> {
  const found: string[] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...(await everyFile(path)))
    else found.push(path)
  }
  return found
}

beforeEach(async () => {
  for (const name of ['ANTHROPIC_API_KEY', 'ROSTER_HOME']) saved[name] = process.env[name]
  home = await mkdtemp(join(tmpdir(), 'roster-atrest-home-'))
  renderer = await mkdtemp(join(tmpdir(), 'roster-atrest-ui-'))
  await writeFile(join(renderer, 'index.html'), '<!doctype html>')
  process.env['ROSTER_HOME'] = home
  process.env['ANTHROPIC_API_KEY'] = MARKER
  port = await freePort()
})

afterEach(async () => {
  await running?.close()
  running = null
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  await rm(home, { recursive: true, force: true })
  await rm(renderer, { recursive: true, force: true })
})

function rpc(channel: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/rpc/${encodeURIComponent(channel)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: `http://localhost:${port}` },
    body: JSON.stringify({ args: [] }),
  })
}

describe('the agent keys on the volume', () => {
  test('a run that reads runners and agents leaves the key nowhere under ROSTER_HOME', async () => {
    running = await startRosterServer({
      host: '127.0.0.1',
      port,
      publicOrigin: `http://localhost:${port}`,
      rendererDir: renderer,
      version: '0.0.0-atrest',
    })

    const runners = await rpc('runners:list')
    const agents = await rpc('agents:list')
    expect(runners.status).toBe(200)
    expect(agents.status).toBe(200)
    await running.close()
    running = null

    const files = await everyFile(home)
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      expect(await readFile(file, 'utf8').catch(() => ''), file).not.toContain(MARKER)
    }
  }, 60_000)
})
