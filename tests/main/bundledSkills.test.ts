import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { Skill } from '@shared/types'
import {
  BUNDLED_SKILLS,
  enabledSkillsFor,
  installBundledSkills,
} from '@main/store/bundledSkills'

let home: string

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'roster-bundled-'))
  process.env['ROSTER_HOME'] = home
})

afterEach(async () => {
  delete process.env['ROSTER_HOME']
  await rm(home, { recursive: true, force: true })
})

function library(...names: string[]): Skill[] {
  return names.map((name) => ({ name, path: `/lib/${name}`, files: [], lastEditedMs: 0 }))
}

describe('bundled skills', () => {
  test('ships roster-task-board', () => {
    expect(Object.keys(BUNDLED_SKILLS)).toContain('roster-task-board')
  })

  test('installs each bundled skill into the library with frontmatter', async () => {
    await installBundledSkills()

    const text = await readFile(join(home, 'skills', 'roster-task-board', 'SKILL.md'), 'utf8')
    expect(text.startsWith('---\nname: roster-task-board\n')).toBe(true)
    expect(text).toContain('## 3. While you work')
  })

  test('overwrites an older copy so the library tracks the release', async () => {
    await installBundledSkills()
    const path = join(home, 'skills', 'roster-task-board', 'SKILL.md')
    await writeFile(path, 'stale', 'utf8')

    await installBundledSkills()

    expect(await readFile(path, 'utf8')).not.toBe('stale')
  })

  test('every agent gets the bundled skill, even with an empty skills list', () => {
    const skills = enabledSkillsFor([], library('roster-task-board', 'pr-review'))

    expect(skills.map((skill) => skill.name)).toEqual(['roster-task-board'])
  })

  test('an agent keeps its own skills alongside the bundled one, without duplicates', () => {
    const skills = enabledSkillsFor(
      ['pr-review', 'roster-task-board'],
      library('roster-task-board', 'pr-review', 'adr-writer'),
    )

    expect(skills.map((skill) => skill.name).sort()).toEqual(['pr-review', 'roster-task-board'])
  })
})
