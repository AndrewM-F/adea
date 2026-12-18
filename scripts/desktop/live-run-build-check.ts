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
// A local dev release (local-release `desktop` step) pushes no git tag. For one, pass the release
// feed's ledger with `--feed-index <file>`: when the tag doesn't resolve in git, the check takes
// that tag's `sourceSha` from the ledger (https://adea.dev/releases/adea/index.json) and runs the
// same checks on that commit. Downloading the ledger is the caller's step; nothing here fetches.
//
// It prints one JSON line with the facts and exits 1 when any check fails. It never fetches:
// run `git fetch --tags origin` first.
//
// usage: bun scripts/desktop/live-run-build-check.ts <tag> [--base origin/main]
//          [--min-pi-host workspace-v9.1.1] [--expect-pi-host workspace-vX.Y.Z] [--repo <dir>]
//          [--feed-index <index.json>]

import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'

export const PIN_PATH = 'apps/desktop/shell/src/pi-device/pi-host-pin.json'
export const DEFAULT_BASE = 'origin/main'
// workspace-v8.0.0 composed no production lead (every lead call answered
// PI_LEAD_NOT_CONFIGURED; fixed in control-plane caa0d8fc, released in 9.0.0). Hosts before
// 9.1.1 hold only the Octy v1 lead profile, whose input hold is exhausted by a 1M-context lead
// (PI_CONSERVATIVE_INPUT_BUDGET_EXHAUSTED; fixed in control-plane #1611), and they refuse the v2
// pin. Hosts before 10.3.0 do not publish the Octy v3 profile Adea now pins (role
// instructions sent to the model, rich output), so the first pi-host a live run can use is 10.3.0.
export const DEFAULT_MIN_PI_HOST = 'workspace-v10.3.0'

const RELEASE = /^workspace-v(\d+)\.(\d+)\.(\d+)$/
const SHA256 = /^[0-9a-f]{64}$/

/** The fields of a pi-host pin this check reads. */
export interface PiHostPin {
  readonly release?: unknown
  readonly sha256?: unknown
}

/** The facts a build check established, and every reason it refused. */
export interface BuildCheckResult {
  tag: string
  base: string
  pass: boolean
  problems: string[]
  commit?: string
  source?: string
  baseCommit?: string
  piHost?: { release: unknown; sha256: unknown }
}

/** Parses `workspace-vX.Y.Z` into numbers, or undefined for anything else (pre-releases too). */
export function parseRelease(release: unknown): number[] | undefined {
  const match = typeof release === 'string' ? RELEASE.exec(release) : null
  return match ? match.slice(1, 4).map(Number) : undefined
}

export function compareReleases(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1
  }
  return 0
}

/** The full `sourceSha` the release feed's ledger records for `tag`, or why it can't be used. */
export function feedSourceSha(
  indexText: string,
  tag: string
): { value?: string; problem?: string } {
  let index: { releases?: unknown }
  try {
    index = JSON.parse(indexText) as { releases?: unknown }
  } catch {
    return { problem: 'feed index is not JSON' }
  }
  const releases = Array.isArray(index?.releases)
    ? (index.releases as { tag?: unknown; sourceSha?: unknown }[])
    : undefined
  if (!releases) return { problem: 'feed index has no releases list' }
  const matches = releases.filter((entry) => entry && entry.tag === tag)
  if (matches.length !== 1)
    return { problem: `feed index has ${matches.length} entries for ${tag}, not one` }
  const sha = matches[0].sourceSha
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha))
    return { problem: `feed entry for ${tag} has no full sourceSha` }
  return { value: sha }
}

function git(repo: string, args: readonly string[]) {
  return hostSync(() => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    return { ok: result.status === 0, out: (result.stdout ?? '').trim() }
  })
}

/** What one build check is asked for. */
export interface BuildCheckOptions {
  repo?: string
  tag: string
  base?: string
  minPiHost?: string
  expectPiHost?: string
  feedIndex?: string
}

/** Runs every check and returns the facts plus the list of failures (empty means pass). */
export const checkBuildEffect = ({
  repo = '.',
  tag,
  base = DEFAULT_BASE,
  minPiHost = DEFAULT_MIN_PI_HOST,
  expectPiHost,
  feedIndex,
}: BuildCheckOptions): Effect.Effect<BuildCheckResult, HostOperationFailure> =>
  Effect.gen(function* () {
    const problems: string[] = []
    const minimum = parseRelease(minPiHost)
    if (!minimum) problems.push(`--min-pi-host ${minPiHost} is not a workspace-vX.Y.Z release`)
    let commit = yield* git(repo, ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`])
    let source = 'tag'
    if ((!commit.ok || commit.out === '') && feedIndex !== undefined) {
      const sha = feedSourceSha(feedIndex, tag)
      if (sha.problem) return { tag, base, pass: false, problems: [...problems, sha.problem] }
      commit = yield* git(repo, ['rev-parse', '--verify', '--quiet', `${sha.value}^{commit}`])
      if (!commit.ok || commit.out !== sha.value)
        return {
          tag,
          base,
          pass: false,
          problems: [...problems, `feed source ${sha.value} for ${tag} is not in this repository`],
        }
      source = 'feed'
    }
    if (!commit.ok || commit.out === '') {
      return { tag, base, pass: false, problems: [...problems, `tag ${tag} does not resolve`] }
    }
    const baseCommit = yield* git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`])
    if (!baseCommit.ok || baseCommit.out === '') problems.push(`base ${base} does not resolve`)
    else if (!(yield* git(repo, ['merge-base', '--is-ancestor', commit.out, baseCommit.out])).ok)
      problems.push(`tag ${tag} (${commit.out}) is not on ${base}: it was cut from another line`)

    const shown = yield* git(repo, ['show', `${commit.out}:${PIN_PATH}`])
    let pin: PiHostPin | undefined
    if (!shown.ok) problems.push(`tag ${tag} has no ${PIN_PATH}`)
    else {
      try {
        pin = JSON.parse(shown.out) as PiHostPin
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
      source,
      base,
      baseCommit: baseCommit.out,
      piHost: pin ? { release: pin.release, sha256: pin.sha256 } : undefined,
      pass: problems.length === 0,
      problems,
    }
  })

/** Runs every check and returns the facts plus the list of failures (empty means pass). */
export function checkBuild(options: BuildCheckOptions): BuildCheckResult {
  return runHostSync(checkBuildEffect(options))
}

function parseArgs(argv: readonly string[]): {
  tag: string
  base?: string
  minPiHost?: string
  expectPiHost?: string
  repo?: string
  feedIndexPath?: string
} {
  const options: {
    base?: string
    minPiHost?: string
    expectPiHost?: string
    repo?: string
    feedIndexPath?: string
  } = {}
  const positional: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = (): string => {
      const next = argv[index + 1]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === '--base') options.base = value()
    else if (arg === '--min-pi-host') options.minPiHost = value()
    else if (arg === '--expect-pi-host') options.expectPiHost = value()
    else if (arg === '--repo') options.repo = value()
    else if (arg === '--feed-index') options.feedIndexPath = value()
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`)
    else positional.push(arg)
  }
  if (positional.length !== 1) throw new Error('give exactly one tag')
  return { ...options, tag: positional[0] }
}

type MainIo = {
  stdout: { write: (chunk: string) => unknown }
  stderr: { write: (chunk: string) => unknown }
}

export const mainEffect = (
  argv: readonly string[],
  io: MainIo = { stdout: process.stdout, stderr: process.stderr }
) =>
  Effect.gen(function* () {
    let options: ReturnType<typeof parseArgs>
    try {
      options = parseArgs(argv)
    } catch (error) {
      io.stderr.write(
        `${(error as Error).message}\nusage: live-run-build-check.ts <tag> [--base origin/main] [--min-pi-host workspace-v9.1.1] [--expect-pi-host <release>] [--repo <dir>] [--feed-index <index.json>]\n`
      )
      return 2
    }
    const { feedIndexPath, ...rest } = options
    let feedIndex: string | undefined
    if (feedIndexPath !== undefined) {
      const read = yield* hostSync(() => readFileSync(feedIndexPath, 'utf8')).pipe(
        Effect.orElseSucceed(() => undefined)
      )
      if (read === undefined) {
        io.stderr.write(`cannot read --feed-index ${feedIndexPath}\n`)
        return 2
      }
      feedIndex = read
    }
    const result = yield* checkBuildEffect({
      ...rest,
      ...(feedIndex !== undefined ? { feedIndex } : {}),
    })
    io.stdout.write(`${JSON.stringify(result)}\n`)
    return result.pass ? 0 : 1
  })

export function main(
  argv: readonly string[],
  io: MainIo = { stdout: process.stdout, stderr: process.stderr }
): number {
  return runHostSync(mainEffect(argv, io))
}

if (import.meta.main) process.exit(main(process.argv.slice(2)))
