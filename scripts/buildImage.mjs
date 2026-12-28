// Builds the Roster server image for both arches and tags it for ghcr.io.
//
//   node scripts/buildImage.mjs --dry-run   print the command, run nothing
//   node scripts/buildImage.mjs             build both arches, push nothing
//   node scripts/buildImage.mjs --push      build both arches and push the tag
//
// Nothing here logs in. The login step is written in deploy/RUNBOOK.md and is
// run by a person, with the token in their own environment.
//
// ROSTER_IMAGE overrides the repository; ROSTER_PLATFORMS overrides the arches.
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const repository = process.env.ROSTER_IMAGE ?? 'ghcr.io/jwnwilson/roster'
const platforms = process.env.ROSTER_PLATFORMS ?? 'linux/arm64,linux/amd64'
const push = process.argv.includes('--push')
const dryRun = process.argv.includes('--dry-run')
const tag = `${repository}:${pkg.version}`

const args = ['buildx', 'build', '--platform', platforms, '-t', tag, ...(push ? ['--push'] : []), '.']
const printable = `docker ${args.join(' ')}`

if (dryRun) {
  console.log(printable)
  process.exit(0)
}

console.log(push ? `Building and pushing ${tag} for ${platforms}` : `Building ${tag} for ${platforms} (not pushed)`)
const result = spawnSync('docker', args, { stdio: 'inherit' })
process.exitCode = result.status ?? 1
