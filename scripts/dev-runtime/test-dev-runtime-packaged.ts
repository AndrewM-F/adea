// Named M12 packaged lane (#426, extended by the M12 packaged-evidence wave):
// builds the desktop shell through Electrobun — the single-UI client first,
// then the Bun main process with bundled CEF and the STAGED terminal sidecar
// component — and runs the packaged macOS evidence suite against the real
// bundled layout, recording retained artifacts under git-ignored
// artifacts/packaged/. Exits nonzero when the build or any packaged proof
// fails.
//
// The executable body is `runPackagedLane`, and every side effect it has —
// the subprocess spawns, the filesystem the bundle selection reads, the lane
// summary it writes and its exit — is injected. The production path passes the
// real ones; a test passes fakes, so the failure and success paths can be
// exercised without a build, a bundle or an app. Nothing about the checks
// themselves is injectable: the real build command, the real fail-closed
// bundle selection and the real proof set are what run.
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'

import { writeLaneSummary, type LaneSummaryInput } from './dev-runtime-lane-report.ts'
import {
  packagedLaneExitCode,
  selectDevAppBundle,
} from '../../apps/desktop/shell/scripts/packaged-bundle-selection.ts'
import { hostNative, hostSync, runHostEffect, runHostMain } from '../tooling/host-effect.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const startedAt = new Date()
const command = 'bun run test:packaged'
const shellScripts = path.join(root, 'apps/desktop/shell/scripts')

/** One packaged proof: the script that runs it, the artifact it writes and the line it prints. */
export interface PackagedProof {
  readonly name: string
  readonly script: string
  readonly artifact: string
  readonly required: boolean
  readonly args: string[]
  readonly expect: string
}

/** What one packaged proof established. */
export interface PackagedProofResult {
  readonly name: string
  readonly exitCode: number
  readonly artifact: string
  readonly passed: boolean
  readonly timedOut: boolean
}

/** The part of a spawned command's result the lane reads. */
export type LaneCommandResult = {
  status: number | null
  signal?: NodeJS.Signals | null
}

/** Runs one lane command. The default is `spawnSync` with inherited output. */
export type LaneSpawn = (
  command: string,
  args: string[],
  options: { stdio: 'inherit'; env: NodeJS.ProcessEnv; timeout?: number }
) => LaneCommandResult

/** The side effects the lane runs over; every default is the production one. */
export interface PackagedLaneDeps {
  readonly buildRoot?: string
  readonly exists?: (path: string) => boolean
  readonly exit?: (code: number) => void
  readonly listDirectory?: (dir: string) => readonly string[]
  readonly spawn?: LaneSpawn
  readonly startedAt?: Date
  readonly writeSummary?: (lane: string, input: LaneSummaryInput) => Promise<unknown>
}

// The filesystem seams the bundle selection runs over: the names of the
// DIRECTORIES in a directory, and whether a path exists. An unreadable or
// absent directory simply lists as empty, which the selection treats as
// "no candidate" rather than as an error.
function listDirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

// Packaged proofs against the REAL bundled layout. `required` proofs fail
// the lane.
function packagedProofs(bundle: string): PackagedProof[] {
  return [
    {
      name: 'terminal-core',
      script: 'packaged-terminal-smoke.ts',
      artifact: 'artifacts/packaged/terminal-core.json',
      required: true,
      args: ['--app-bundle', bundle, '--artifact', 'artifacts/packaged/terminal-core.json'],
      expect: 'PACKAGED-TERMINAL-CORE PASS',
    },
    {
      name: 'worktree-containment',
      script: 'packaged-worktree-smoke.ts',
      artifact: 'artifacts/packaged/worktree-containment.json',
      required: true,
      args: ['--app-bundle', bundle, '--artifact', 'artifacts/packaged/worktree-containment.json'],
      expect: 'PACKAGED-WORKTREE-CONTAINMENT PASS',
    },
    {
      name: 'browser-matrix',
      script: 'packaged-browser-matrix.ts',
      artifact: 'artifacts/packaged/browser-matrix.json',
      required: true,
      args: ['--app-bundle', bundle, '--artifact', 'artifacts/packaged/browser-matrix.json'],
      expect: 'PACKAGED-BROWSER-MATRIX PASS',
    },
  ]
}

/**
 * The lane's executable body.
 *
 * `deps` carries the side effects; every default is the production one, so the
 * production path is the same code with nothing injected. The build command,
 * the fail-closed bundle selection and the proof set are NOT injectable: the
 * lane always runs the real build and always proves against the real bundle.
 */
export const runPackagedLaneEffect = (deps: PackagedLaneDeps = {}) =>
  Effect.gen(function* () {
    const {
      buildRoot = path.join(root, 'apps/desktop/shell/build'),
      exists = existsSync,
      exit = process.exit,
      listDirectory = listDirectories,
      spawn = spawnSync,
      startedAt: laneStartedAt = startedAt,
      writeSummary = writeLaneSummary,
    } = deps

    // The single-UI client must exist before the shell bundles it; the shell
    // build (apps/desktop/scripts/shell.ts) also bundles the Dev Runtime
    // terminal sidecar into Contents/Resources/app/dev-runtime-sidecar.
    const build = yield* hostSync(() =>
      spawn('bun', ['run', '--cwd', 'apps/desktop', 'shell:build'], {
        stdio: 'inherit',
        env: process.env,
      })
    )
    // The lane drives the one bundle the repository pins as the development
    // target. A stable-only, wrong-architecture, wrong-layout or ambiguous build
    // root is REJECTED: the packaged proofs would then run against a bundle the
    // lane does not mean to prove.
    const selection =
      build.status === 0
        ? yield* hostSync(() => selectDevAppBundle({ buildRoot, exists, listDirectory }))
        : { bundle: null, reason: 'build-failed' }
    const bundle = selection.bundle
    if (build.status !== 0 || !bundle) {
      // A build that SUCCEEDED but produced no usable bundle is a lane failure,
      // so the exit code is nonzero even though the build's own status was 0.
      const exitCode = packagedLaneExitCode({ buildStatus: build.status, bundle })
      yield* hostNative(() =>
        writeSummary('packaged', {
          command,
          status: 'failed',
          startedAt: laneStartedAt,
          details: {
            exitCode,
            bundle: bundle ? path.relative(root, bundle) : null,
            error:
              build.status !== 0
                ? 'the Electrobun build failed'
                : `the Electrobun build did not produce a usable dev app bundle (${selection.reason})`,
          },
        })
      )
      // The production exit never returns; the return keeps a test's seam from
      // running the proofs after the lane has already failed.
      yield* hostSync(() => exit(exitCode))
      return
    }

    const results: PackagedProofResult[] = []
    const warnings: string[] = []
    for (const proof of packagedProofs(bundle)) {
      process.stdout.write(`\n=== packaged proof: ${proof.name} ===\n`)
      const run = yield* hostSync(() =>
        spawn('bun', [path.join(shellScripts, proof.script), ...proof.args], {
          stdio: 'inherit',
          env: process.env,
          timeout: 600_000,
        })
      )
      const exitCode = run.status ?? (run.signal === 'SIGTERM' ? 124 : 1)
      const timedOut = run.signal === 'SIGTERM'
      const passed = exitCode === 0
      results.push({ name: proof.name, exitCode, artifact: proof.artifact, passed, timedOut })
      if (!passed && proof.required) {
        yield* hostNative(() =>
          writeSummary('packaged', {
            command,
            status: 'failed',
            startedAt: laneStartedAt,
            details: {
              bundle: path.relative(root, bundle),
              proofs: results,
              warnings,
            },
          })
        )
        yield* hostSync(() => exit(exitCode || 1))
        return
      }
      if (!passed && !proof.required) {
        warnings.push(
          `${proof.name}: exited ${exitCode} — the transport defect no longer reproduces; ` +
            'the below-ring durable bridge replay is proven by the terminal-replay lane ' +
            '(bridge + whole-ring replay, then seeded retention-GC eviction with a ' +
            'deterministic resync anchor), so this probe stays only as a finding recorder'
        )
      }
    }

    yield* hostNative(() =>
      writeSummary('packaged', {
        command,
        status: 'passed',
        startedAt: laneStartedAt,
        details: {
          bundle: path.relative(root, bundle),
          proofs: results,
          warnings,
          artifacts: packagedProofs(bundle).map((proof) => proof.artifact),
        },
      })
    )
    yield* hostSync(() => exit(0))
  })

/** The lane for Promise callers; a seam that throws (a test's exit) rejects with what it threw. */
export function runPackagedLane(deps: PackagedLaneDeps = {}): Promise<void> {
  return runHostEffect(runPackagedLaneEffect(deps))
}

// The lane runs when this file is the program; importing it for a test must not
// start a build.
if (import.meta.main) {
  await runHostMain(runPackagedLaneEffect())
}
