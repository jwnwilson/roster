import { mkdtemp, readFile, rm, access, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { BUNDLED_SKILLS, installBundledSkills } from '@main/store/bundledSkills'
import { SkillStore } from '@main/store/skills'
import { skillsDir, pluginManifestPath, mcpConfigPath } from '@main/store/paths'
import { seedIfEmpty } from '@main/store/seed'

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-bundled-'))
  process.env['ROSTER_HOME'] = home
})

afterEach(async () => {
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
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
