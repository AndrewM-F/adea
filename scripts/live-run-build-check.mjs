#!/usr/bin/env bun
// Live-run build check (checklist L01): is this desktop build tag one the live run may use?
//
// The old check, `git tag --contains <commit>`, named commits from before main's history was
// rewritten on 2026-11-04, so it can no longer pass on current main. This check names nothing
// historical. It reads only the tag itself and the base branch:
//
// 1. the tag resolves to a commit, and that commit is on the base branch (default origin/main),
//    so the build was cut from the line under test, not from the pre-rewrite line;
// 2. the tag's own `apps/desktop/shell/src/pi-device/pi-host-pin.json` names a pi-host
//    `workspace-vX.Y.Z` release at or above the minimum, with a 64-hex sha256 digest;
// 3. optionally, `--expect-pi-host <release>` must equal the pinned release, for example the
//    release the About panel or `adea --version` reports.
//
// It prints one JSON line with the facts and exits 1 when any check fails. It never fetches:
// run `git fetch --tags origin` first.
//
// usage: bun scripts/live-run-build-check.mjs <tag> [--base origin/main]
//          [--min-pi-host workspace-v9.1.1] [--expect-pi-host workspace-vX.Y.Z] [--repo <dir>]

import { spawnSync } from 'node:child_process'

export const PIN_PATH = 'apps/desktop/shell/src/pi-device/pi-host-pin.json'
export const DEFAULT_BASE = 'origin/main'
// workspace-v8.0.0 composed no production lead (every lead call answered
// PI_LEAD_NOT_CONFIGURED; fixed in control-plane caa0d8fc, released in 9.0.0). Hosts before
// 9.1.1 hold only the Octy v1 lead profile, whose input hold is exhausted by a 1M-context lead
// (PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED; fixed in control-plane #1611), and they refuse the v2
// pin Adea now sends, so the first pi-host a live run can use is 9.1.1.
export const DEFAULT_MIN_PI_HOST = 'workspace-v9.1.1'

const RELEASE = /^workspace-v(\d+)\.(\d+)\.(\d+)$/
const SHA256 = /^[0-9a-f]{64}$/

/** Parses `workspace-vX.Y.Z` into numbers, or undefined for anything else (pre-releases too). */
export function parseRelease(release) {
  const match = typeof release === 'string' ? RELEASE.exec(release) : null
  return match ? match.slice(1, 4).map(Number) : undefined
}

export function compareReleases(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

function git(repo, args) {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
}

/** Runs every check and returns the facts plus the list of failures (empty means pass). */
export function checkBuild({
  repo = '.',
  tag,
  base = DEFAULT_BASE,
  minPiHost = DEFAULT_MIN_PI_HOST,
  expectPiHost,
}) {
  const problems = []
  const minimum = parseRelease(minPiHost)
  if (!minimum) problems.push(`--min-pi-host ${minPiHost} is not a workspace-vX.Y.Z release`)
  const commit = git(repo, ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`])
  if (!commit.ok || commit.out === '') {
    return { tag, base, pass: false, problems: [...problems, `tag ${tag} does not resolve`] }
  }
  const baseCommit = git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])
  if (!baseCommit.ok || baseCommit.out === '') problems.push(`base ${base} does not resolve`)
  else if (!git(repo, ['merge-base', '--is-ancestor', commit.out, baseCommit.out]).ok)
    problems.push(`tag ${tag} (${commit.out}) is not on ${base}: it was cut from another line`)

  const shown = git(repo, ['show', `${commit.out}:${PIN_PATH}`])
  let pin
  if (!shown.ok) problems.push(`tag ${tag} has no ${PIN_PATH}`)
  else {
    try {
      pin = JSON.parse(shown.out)
    } catch {
      problems.push(`${PIN_PATH} at ${tag} is not JSON`)
    }
  }
  if (pin) {
    const release = parseRelease(pin.release)
    if (!release)
      problems.push(`pinned pi-host release ${String(pin.release)} is not workspace-vX.Y.Z`)
    else if (minimum && compareReleases(release, minimum) < 0)
      problems.push(`pinned pi-host ${pin.release} is older than ${minPiHost}`)
    if (typeof pin.sha256 !== 'string' || !SHA256.test(pin.sha256))
      problems.push('pinned pi-host sha256 is not 64 lowercase hex characters')
    if (expectPiHost !== undefined && pin.release !== expectPiHost)
      problems.push(`pinned pi-host ${pin.release} is not the expected ${expectPiHost}`)
  }
  return {
    tag,
    commit: commit.out,
    base,
    baseCommit: baseCommit.out,
    piHost: pin ? { release: pin.release, sha256: pin.sha256 } : undefined,
    pass: problems.length === 0,
    problems,
  }
}

function parseArgs(argv) {
  const options = {}
  const positional = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === '--base') options.base = value()
    else if (arg === '--min-pi-host') options.minPiHost = value()
    else if (arg === '--expect-pi-host') options.expectPiHost = value()
    else if (arg === '--repo') options.repo = value()
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
    else positional.push(arg)
  }
  if (positional.length !== 1) throw new Error('give exactly one tag')
  return { ...options, tag: positional[0] }
}

export function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    io.stderr.write(
      `${error.message}\nusage: live-run-build-check.mjs <tag> [--base origin/main] [--min-pi-host workspace-v9.1.1] [--expect-pi-host <release>] [--repo <dir>]\n`
    )
    return 2
  }
  const result = checkBuild(options)
  io.stdout.write(`${JSON.stringify(result)}\n`)
  return result.pass ? 0 : 1
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
