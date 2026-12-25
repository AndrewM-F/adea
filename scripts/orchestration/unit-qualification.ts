/**
 * The unit lane for a fleet qualification run: every suite runs, whatever the others did.
 *
 * `vp run orch:unit` stops starting tasks once one fails, so one failing suite hides the result of
 * every suite after it (adea pipeline 3073366676 ran 9 of its tasks). A qualification run reports on
 * one exact commit and must say which suites pass and which fail. This runs each suite's task on its
 * own, keeps going after a failure, and exits non-zero if any suite failed or did not run.
 *
 * It also makes each JUnit `file` repo-relative. Bun writes paths relative to the suite's own
 * workspace (`tests/a.test.ts`), which is not unique across workspaces; fleet qualification names a
 * skipped test by file, so the path has to say which workspace it is in.
 *
 * ADEA_UNIT_PART runs one half of the lane, so two jobs can share it: `suites` is every per-workspace
 * suite, `coverage` is the coverage run. Unset runs both. The two halves together are the whole lane.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'

import { type HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import { buildTasks, discoverWorkspaces } from './orch-graph.ts'

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)))

type QualificationSuite = {
  name: string | null
  report: string
  workspace?: string
}

export type QualificationPart = 'all' | 'suites' | 'coverage'

type QualificationOutcome = { suite: string; passed: boolean }

type QualificationLaneOptions = {
  suites: readonly QualificationSuite[]
  part?: QualificationPart
  run: (command: string, args: string[]) => number | null
  junitDirectory?: string
  limit?: string
  vp?: string
  files?: {
    existsSync: (path: string) => boolean
    readFileSync: (path: string, encoding: 'utf8') => string
    writeFileSync: (path: string, content: string) => void
  }
  log?: Pick<Console, 'log' | 'error'>
}

/** The suites `orch:unit` covers, each as its own task, in a stable order, with where its tests live. */
export function qualificationSuites(directory: string = root): QualificationSuite[] {
  // Only the task names are read here, so the toolchain identity written into commands is unused.
  const tasks = buildTasks(directory, 'unused')
  const workspaces = new Map(
    discoverWorkspaces(directory).map((workspace) => [workspace.short, workspace.dir])
  )
  const suites: QualificationSuite[] = (tasks['orch:test'].dependsOn ?? [])
    .filter((name) => name.endsWith(':test'))
    .toSorted()
    .map((name) => {
      const short = name.split(':')[1]
      return { name, report: `unit-${short}.xml`, workspace: workspaces.get(short) }
    })
  const desktop = suites.find((suite) => suite.workspace === 'apps/desktop')
  // The desktop suite's task depends on the watcher proof, which writes its own report.
  const extra = desktop
    ? [{ name: null, report: 'unit-desktop-watcher.xml', workspace: desktop.workspace }]
    : []
  return [...suites, ...extra]
}

/** The half of the lane ADEA_UNIT_PART names. An unknown name throws, so a typo cannot skip tests. */
export function qualificationPart(value: string | undefined): QualificationPart {
  if (value === undefined || value === '' || value === 'all') return 'all'
  if (value === 'suites' || value === 'coverage') return value
  throw new Error(`ADEA_UNIT_PART must be all, suites or coverage, not ${JSON.stringify(value)}`)
}

/** Prefix every workspace-relative `file` attribute with the workspace folder. Idempotent. */
export function repoRelativeJunit(xml: string, workspace: string | undefined): string {
  if (!workspace) return xml
  return xml.replaceAll(/ file="([^"]*)"/g, (match, path: string) =>
    path === '' || path.startsWith('/') || path.startsWith(`${workspace}/`)
      ? match
      : ` file="${workspace}/${path}"`
  )
}

/**
 * Runs every suite and returns the process exit code. `run(command, args)` returns an exit status;
 * the file functions and `log` are passed in so the lane can be exercised without starting anything.
 */
export const runQualificationLaneEffect = ({
  suites,
  part = 'all',
  run,
  junitDirectory,
  limit = '4',
  vp = 'vp',
  files = { existsSync, readFileSync, writeFileSync },
  log = console,
}: QualificationLaneOptions): Effect.Effect<number, HostOperationFailure> =>
  Effect.gen(function* () {
    const outcomes: QualificationOutcome[] = []
    for (const suite of part === 'coverage' ? [] : suites) {
      const name = suite.name
      if (name) {
        log.log(`\n=== ${name} ===`)
        const status = yield* hostSync(() => run(vp, ['run', '--concurrency-limit', limit, name]))
        outcomes.push({ suite: name, passed: status === 0 })
      }
      if (junitDirectory) {
        const report = join(junitDirectory, suite.report)
        if (yield* hostSync(() => files.existsSync(report))) {
          yield* hostSync(() =>
            files.writeFileSync(
              report,
              repoRelativeJunit(files.readFileSync(report, 'utf8'), suite.workspace)
            )
          )
        } else {
          // Bun exits 0 when it cannot write its report, so a suite without one has not passed.
          log.log(`no report at ${report}: counted as failed`)
          outcomes.push({ suite: `${suite.report} (report)`, passed: false })
        }
      }
    }
    if (part !== 'suites') {
      // The coverage run holds the auth, db and script suites. Its task depends on the suites above only
      // to order load, so it is started directly: a failed suite must not keep these from running.
      log.log('\n=== test:coverage ===')
      const coverageArgs = junitDirectory
        ? ['--reporter=junit', `--reporter-outfile=${join(junitDirectory, 'unit-coverage.xml')}`]
        : []
      const built = yield* hostSync(() =>
        run(vp, ['run', '--concurrency-limit', limit, 'orch:build'])
      )
      const coverage =
        built === 0
          ? yield* hostSync(() => run('bun', ['run', 'test:coverage', ...coverageArgs]))
          : built
      const coverageReport = junitDirectory ? join(junitDirectory, 'unit-coverage.xml') : undefined
      const coverageReported =
        !coverageReport || built !== 0 || (yield* hostSync(() => files.existsSync(coverageReport)))
      if (!coverageReported) log.log(`no report at ${coverageReport}: counted as failed`)
      outcomes.push({ suite: 'test:coverage', passed: coverage === 0 && coverageReported })
    }

    log.log('\nQualification unit lane, every suite:')
    for (const outcome of outcomes) {
      log.log(`  ${outcome.passed ? 'passed' : 'FAILED'}  ${outcome.suite}`)
    }
    const failed = outcomes.filter((outcome) => !outcome.passed)
    if (failed.length > 0) {
      log.error(`${failed.length} of ${outcomes.length} unit suites failed.`)
      return 1
    }
    return 0
  })

export function runQualificationLane(options: QualificationLaneOptions): number {
  return runHostSync(runQualificationLaneEffect(options))
}

if (import.meta.main) {
  process.exit(
    runHostSync(
      runQualificationLaneEffect({
        suites: qualificationSuites(),
        part: qualificationPart(process.env['ADEA_UNIT_PART']),
        run: (command, args) =>
          spawnSync(command, args, { cwd: root, stdio: 'inherit', env: process.env }).status,
        junitDirectory: process.env['ADEA_JUNIT_DIR'],
        limit: process.env['ADEA_TEST_CONCURRENCY'] ?? '4',
        vp: join(root, 'node_modules', '.bin', 'vp'),
      })
    )
  )
}
