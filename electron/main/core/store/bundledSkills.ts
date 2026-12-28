import { mkdir, writeFile, access, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { skillsDir } from './paths'
import { writeSkillPluginManifest } from './skillPlugin'

/**
 * Skills Roster ships with, installed into the library on every launch.
 *
 * Seeding (`seedIfEmpty`) runs once, on an empty install, so a skill added in
 * a later release would never reach an existing user's library. These are
 * written when missing and left alone when present: a user who edits or
 * deletes one keeps that choice, and a release can only add, never overwrite.
 *
 * Agents pick up every library skill by default when they are created, so a
 * bundled skill is on for new agents without touching any agent.toml.
 */
export const BUNDLED_SKILLS: Record<string, string> = {
  'pr-evidence': `---
name: pr-evidence
description: "Test a change on the locally running app, capture screenshots of what was tested, and attach the screenshots and a verification record to the pull request."
---

# PR Evidence

Every change that goes into a pull request must show that it works on the
app running locally, with screenshots where the change is visible. Reviewers
should not have to run the app to trust the PR.

## When to use

- You are about to open or update a pull request.
- You changed anything a user can see or do, or any behaviour a user relies on.
- A change is not visible (refactor, data model, build). Still test it locally
  and record the checks, but screenshots are not required. Say so in the PR.

## Steps

1. **Run the app privately.** Use the worktree for your branch, then start the
   dev build with a private data directory, so test data never reaches a shared
   install:
   \`\`\`bash
   npm install            # only if node_modules is missing
   ROSTER_HOME=/tmp/roster-<branch-slug> npm run dev
   \`\`\`
   Use a scratch directory outside the repo for every screenshot and log.

2. **Write the test plan before you click.** List each behaviour the change
   affects, the exact steps to reach it, and the expected result. Include at
   least one check of a path that did *not* change, to catch regressions.

3. **Exercise each step on the running app.** Use the desktop tools available to
   you (for example \`test_local_desktop\`, browser devtools, or screenshot tools).
   Record for every step:
   - what you did,
   - what you expected,
   - what you observed,
   - PASS or FAIL.

   If a step fails, fix the change or report the failure. Do not record a
   FAIL as PASS, and do not drop it from the table.

4. **Capture screenshots.** Take one per visible state the change introduces
   or alters, and before and after where something existing changed. Crop to
   the relevant window where you can. Name files \`<nn>-<short-description>.png\`
   and keep them in the scratch directory.

5. **Upload screenshots to an evidence branch.** Pull requests cannot host
   images through the API, so keep them on a dedicated branch that is never
   merged:
   - Branch: \`pr-evidence/<branch-name>\`, created from \`origin/main\`.
   - Commit only the PNG files, under \`evidence/<pr-number-or-branch>/\`.
   - Link them by raw URL:
     \`https://raw.githubusercontent.com/<owner>/<repo>/pr-evidence/<branch-name>/evidence/<id>/<file>.png\`
   - Never add screenshots to the feature branch.

6. **Write the verification record into the PR body.** Add a section named
   \`## Verification\` after the summary, containing:
   - The test plan table: step, expected, observed, PASS or FAIL.
   - Each screenshot embedded inline by raw URL, with a one-line caption saying
     what it shows.
   - Anything that could not be tested locally, and why.
   - The result of the project's check command (pass or fail, and the test count).

   Use \`gh pr edit <n> --body-file <file>\` when the PR already exists. The PR
   body covers the whole branch, not only the last commit.

7. **Say what was not verified.** If the change has no visible effect, or a
   system permission (such as Accessibility or Screen Recording) blocked a
   capture, say so in the Verification section and in your hand-off. Never
   imply coverage that was not obtained.

## Rules

- A screenshot does not replace a recorded test step. Where the change is
  visible, both are required.
- Never commit screenshots or logs to the feature branch.
- Never test against a shared data directory. Use a private one.
- Do not claim "tested locally" without the step table behind it.
- A PR whose Verification section is missing is not ready for review.
`,
}

/**
 * Bundled skills that live as real folders under `resources/skills`, and that
 * every agent has enabled whatever its own `skills` list says. Must match the
 * folders in that directory; a test holds the two together.
 */
export const ROSTER_SKILL_NAMES: readonly string[] = ['roster-task-board']

/**
 * Where the folder-based bundled skills are, in the running build.
 *
 * Packaged, electron-builder copies them to `resources/skills` beside the app
 * (`extraResources` in package.json), outside app.asar. Development reads the
 * repo checkout, mirroring desktopHelperPath.
 */
export function bundledSkillsSource(
  isPackaged: boolean,
  resourcesPath: string,
  cwd: string,
): string {
  return isPackaged ? join(resourcesPath, 'skills') : join(cwd, 'resources', 'skills')
}

/**
 * The skills an agent has enabled: the ones its own `skills` list names, plus
 * every folder-based bundled skill. Pure, so the rule is testable without a
 * session.
 */
export function enabledSkillsFor<T extends { name: string }>(
  agentSkills: readonly string[],
  library: readonly T[],
): T[] {
  const wanted = new Set([...agentSkills, ...ROSTER_SKILL_NAMES])
  return library.filter((skill) => wanted.has(skill.name))
}

/**
 * Writes each bundled skill whose directory has no SKILL.md yet, then makes
 * sure the library is loadable as a plugin. Returns the names it installed, so
 * a launch that changes nothing reports nothing.
 *
 * `sourceDir` holds folder-based skills (see ROSTER_SKILL_NAMES). A folder is
 * copied only when its SKILL.md is missing, so a user's edit survives a launch.
 */
export async function installBundledSkills(sourceDir?: string): Promise<string[]> {
  const installed: string[] = []

  if (sourceDir !== undefined) {
    for (const name of await installFolderSkills(sourceDir)) installed.push(name)
  }

  for (const [name, body] of Object.entries(BUNDLED_SKILLS)) {
    const dir = join(skillsDir(), name)
    const path = join(dir, 'SKILL.md')
    if (await exists(path)) continue

    await mkdir(dir, { recursive: true })
    // Flag `wx` so a file created between the check and the write is never
    // replaced: the check alone would race a user editing it.
    await writeFile(path, body, { encoding: 'utf8', flag: 'wx' }).catch((cause: unknown) => {
      if (isAlreadyThere(cause)) return
      throw cause
    })
    installed.push(name)
  }

  if (installed.length > 0) await writeSkillPluginManifest()
  return installed
}

async function installFolderSkills(sourceDir: string): Promise<string[]> {
  const installed: string[] = []
  const entries = await readdir(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = join(skillsDir(), entry.name)
    if (await exists(join(target, 'SKILL.md'))) continue

    await copyTree(join(sourceDir, entry.name), target)
    installed.push(entry.name)
  }
  return installed
}

async function copyTree(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true })
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    if (entry.isDirectory()) await copyTree(source, target)
    else if (entry.isFile()) await writeFile(target, await readFile(source))
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function isAlreadyThere(cause: unknown): boolean {
  return (cause as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}
