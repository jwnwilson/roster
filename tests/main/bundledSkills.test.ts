import { mkdtemp, readFile, readdir, rm, access, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Skill } from '@shared/types'
import {
  BUNDLED_SKILLS,
  ROSTER_SKILL_NAMES,
  bundledSkillsSource,
  enabledSkillsFor,
  installBundledSkills,
} from '@main/core/store/bundledSkills'
import { SkillStore } from '@main/core/store/skills'
import { skillsDir, pluginManifestPath, mcpConfigPath } from '@main/core/store/paths'
import { seedIfEmpty } from '@main/core/store/seed'

let home: string
let source: string

/** The folder-based skills as shipped in the repo, not a copy of them. */
const REPO_SKILLS = fileURLToPath(new URL('../../resources/skills', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-bundled-'))
  source = await mkdtemp(join(tmpdir(), 'roster-bundled-src-'))
  process.env['ROSTER_HOME'] = home
})

afterEach(async () => {
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
  await rm(source, { recursive: true, force: true })
})

describe('installBundledSkills', () => {
  test('ships pr-evidence with a frontmatter name matching its directory', () => {
    expect(BUNDLED_SKILLS['pr-evidence']).toMatch(/^---\nname: pr-evidence\n/)
  })

  test('installs a missing bundled skill and the plugin manifest', async () => {
    const installed = await installBundledSkills()

    expect(installed).toEqual(Object.keys(BUNDLED_SKILLS))
    expect(await readFile(join(skillsDir(), 'pr-evidence', 'SKILL.md'), 'utf8')).toBe(
      BUNDLED_SKILLS['pr-evidence'],
    )
    await expect(access(pluginManifestPath())).resolves.toBeUndefined()
  })

  test('is a no-op on the next launch', async () => {
    await installBundledSkills()

    expect(await installBundledSkills()).toEqual([])
  })

  test('never overwrites a skill the user has edited', async () => {
    await mkdir(join(skillsDir(), 'pr-evidence'), { recursive: true })
    await writeFile(join(skillsDir(), 'pr-evidence', 'SKILL.md'), 'my own version', 'utf8')

    expect(await installBundledSkills()).toEqual([])
    expect(await readFile(join(skillsDir(), 'pr-evidence', 'SKILL.md'), 'utf8')).toBe('my own version')
  })

  test('reinstates a bundled skill whose directory was removed', async () => {
    // The check is for the file, not a record of what the user chose before.
    // Deleting a bundled skill is therefore not sticky; keep an edit if you
    // want to keep it.
    await installBundledSkills()
    await rm(join(skillsDir(), 'pr-evidence'), { recursive: true, force: true })

    expect(await installBundledSkills()).toEqual(['pr-evidence'])
  })

  test('makes the bundled skill visible to the library', async () => {
    await installBundledSkills()

    const store = new SkillStore()
    await store.load()
    expect(store.findAll().map((skill) => skill.name)).toContain('pr-evidence')
  })

  test('a fresh install gets the bundled skill alongside the seeded ones', async () => {
    await seedIfEmpty(mcpConfigPath())
    await installBundledSkills()

    const store = new SkillStore()
    await store.load()
    const names = store.findAll().map((skill) => skill.name)
    expect(names).toContain('pr-evidence')
    expect(names).toContain('repro-harness')
  })
})

function library(...names: string[]): Skill[] {
  return names.map((name) => ({ name, path: `/lib/${name}`, files: [], lastEditedMs: 0 }))
}

async function bundle(name: string, files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    const path = join(source, name, file)
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, text, 'utf8')
  }
}

describe('folder-based roster skills', () => {
  test('copies a missing folder skill into the library byte for byte, with nested files', async () => {
    await bundle('roster-task-board', { 'SKILL.md': '# X\n', 'notes/status.md': 'nested' })

    expect(await installBundledSkills(source)).toContain('roster-task-board')

    expect(await readFile(join(home, 'skills', 'roster-task-board', 'SKILL.md'), 'utf8')).toBe('# X\n')
    expect(await readFile(join(home, 'skills', 'roster-task-board', 'notes', 'status.md'), 'utf8')).toBe(
      'nested',
    )
  })

  test('never overwrites a folder skill the user has edited', async () => {
    await bundle('roster-task-board', { 'SKILL.md': 'release text' })
    const target = join(home, 'skills', 'roster-task-board')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'SKILL.md'), 'my edit', 'utf8')

    expect(await installBundledSkills(source)).not.toContain('roster-task-board')
    expect(await readFile(join(target, 'SKILL.md'), 'utf8')).toBe('my edit')
  })

  test('ignores loose files at the top of the source', async () => {
    await writeFile(join(source, 'README.txt'), 'not a skill', 'utf8')

    await installBundledSkills(source)

    expect(await readdir(join(home, 'skills'))).not.toContain('README.txt')
  })

  test('every roster skill name has a folder with a SKILL.md naming it', async () => {
    const folders = (await readdir(REPO_SKILLS, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    expect(folders.sort()).toEqual([...ROSTER_SKILL_NAMES].sort())
    for (const name of ROSTER_SKILL_NAMES) {
      expect(await readFile(join(REPO_SKILLS, name, 'SKILL.md'), 'utf8')).toContain(`name: ${name}`)
    }
  })

  test('the packaged build ships resources/skills beside the app', async () => {
    const pkg = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      build: { extraResources: Array<{ from: string; to: string }> }
    }

    expect(pkg.build.extraResources).toContainEqual({ from: 'resources/skills', to: 'skills' })
  })

  test('resolves the source to the repo in development and to resources when packaged', () => {
    expect(bundledSkillsSource(false, '/App/Resources', '/dev/roster')).toBe(
      join('/dev/roster', 'resources', 'skills'),
    )
    expect(bundledSkillsSource(true, '/App/Resources', '/dev/roster')).toBe(join('/App/Resources', 'skills'))
  })

  test('every agent gets the roster skill, even with an empty skills list', () => {
    const skills = enabledSkillsFor([], library('roster-task-board', 'pr-review'))

    expect(skills.map((skill) => skill.name)).toEqual(['roster-task-board'])
  })

  test('an agent keeps its own skills alongside the roster one, without duplicates', () => {
    const skills = enabledSkillsFor(
      ['pr-review', 'roster-task-board'],
      library('roster-task-board', 'pr-review', 'adr-writer'),
    )

    expect(skills.map((skill) => skill.name).sort()).toEqual(['pr-review', 'roster-task-board'])
  })
})
