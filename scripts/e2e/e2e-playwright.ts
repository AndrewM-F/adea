// The root tsconfig targets ES2022; these scripts sort arrays and need the ES2023 array lib for `toSorted`.
/// <reference lib="es2023.array" />
import { spawnSync } from 'node:child_process'
import { Effect } from 'effect'

import { hostSync, runHostSync } from '../tooling/host-effect.ts'
import { E2E_DEV_SERVER_SPECS } from './e2e-dev-server-specs.ts'
import { e2eLaneSpecs } from './e2e-inventory.ts'

// Runs the Playwright half of the E2E lane after scripts/e2e/e2e-run.ts has
// prepared the database, browser, and web build. When the Code Foundry E2E lane
// fans out into shards (E2E_TOTAL_SHARDS > 1), the main spec run is partitioned
// by measured spec duration so each runner executes a slice of the suite against
// its own runner-local database. Without shard variables the invocation is
// unchanged.
// Every spec under apps/web/e2e except the few scripts/e2e/e2e-inventory.ts names with a reason, found
// at run time, so a spec joins the lane by existing (including those the test-suite overlay adds).

// Whole-file wall seconds on the GitLab tests runners (Docker linux-arm64 on the Mac), from the
// four-shard run in pipeline 3049661125. Each value is the gap between consecutive test
// completions in the list reporter's timestamped log, so it includes retries, hooks and the
// pauses between tests, rounded up per file; the first file of each shard also carries the web
// server start. direct-session-handoff, lead-role-choices and lead-payer-journey are estimates
// for their bundled harness (helpers/bundled-harness-server.ts), which replaced a per-test
// dev-server page load of several seconds. A new spec gets a conservative estimate until a later
// run supplies data; weights affect placement only, never which specs execute.
const measuredSeconds: Record<string, number> = {
  'account-directory-auth.spec.ts': 31,
  'agent-dev-same-session.spec.ts': 11,
  'agent-edit-revision.spec.ts': 30,
  // Six serial flows on a real Pi host (Nov 2026), plus its first download.
  'agent-view-local.spec.ts': 110,
  'agent-topics.spec.ts': 14,
  'app-library-history.spec.ts': 27,
  'app-library-navigation-mount.spec.ts': 7,
  'appearance-theme-import.spec.ts': 11,
  'appearance.spec.ts': 130,
  'auth-verification-resend.spec.ts': 7,
  'chat-continuity.spec.ts': 8,
  'chat-transcript-composition.spec.ts': 13,
  // Four workers ran its 103 tests in 3.6 minutes (Nov 2026); serial, about four times that.
  'conventional-workspace.spec.ts': 860,
  'cursor-check.spec.ts': 13,
  'desktop-chat-presentation.spec.ts': 1,
  'desktop-first-run-chat.spec.ts': 7,
  // Real-shell boots (Nov 2026), plus about 3 minutes to build the desktop client on a fresh
  // checkout the first time either runs.
  'desktop-real-runtime-keyring.spec.ts': 70,
  'desktop-real-runtime.spec.ts': 280,
  'dev-add-project-bridge-fallback.spec.ts': 7,
  'dev-add-project.spec.ts': 55,
  'dev-browser-pane.spec.ts': 125,
  'dev-child-cancel.spec.ts': 6,
  'dev-session-chat.spec.ts': 54,
  'dev-view-files-tree.spec.ts': 20,
  'dev-view-permissions.spec.ts': 25,
  'dev-view-runtime-terminal.spec.ts': 44,
  'dev-view-terminal.spec.ts': 10,
  'dev-view.spec.ts': 154,
  'direct-session-handoff.spec.ts': 75,
  'group-addressing.spec.ts': 62,
  'history-pane.spec.ts': 86,
  'home-readiness-real.spec.ts': 43,
  'hosted-agent-sim.spec.ts': 134,
  'lead-model-pane.spec.ts': 17,
  'lead-payer-journey.spec.ts': 20,
  'lead-readiness-machine.spec.ts': 13,
  'lead-role-choices.spec.ts': 25,
  'plugins-loading.spec.ts': 4,
  'private-message.spec.ts': 9,
  'runtime-inventory.spec.ts': 98,
  'sidebar-resize.spec.ts': 8,
  'source-control-app.spec.ts': 159,
  'source-control-shell.spec.ts': 63,
  'transcript-day-divider.spec.ts': 3,
  'workspace-archive-lifecycle.spec.ts': 39,
  'workspace-archive-settings.spec.ts': 64,
  'workspace-creation-owner.spec.ts': 21,
  'workspace-deeplink-real.spec.ts': 15,
  'workspace-form.spec.ts': 17,
  'workspace-guest.spec.ts': 23,
  'workspace-lead-entry.spec.ts': 50,
  'workspace-loading.spec.ts': 2,
  'workspace-menu.spec.ts': 2,
  'workspace-nav.spec.ts': 18,
  'workspace-navigation-presentation.spec.ts': 40,
  'workspace-platform-boundary.spec.ts': 4,
  'workspace-project-placement.spec.ts': 8,
  'workspace-settings.spec.ts': 145,
  'workspace-tooltip.spec.ts': 11,
  'workspace-updates.spec.ts': 49,
}

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return hostSync(() => {
    const result = spawnSync(command, args, { stdio: 'inherit', env })
    if (result.error) throw result.error
    if (result.status !== 0) {
      throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`)
    }
  })
}

const mainEffect = Effect.gen(function* () {
  const specs = e2eLaneSpecs()

  const total =
    process.env.E2E_TOTAL_SHARDS === undefined ? 1 : Number(process.env.E2E_TOTAL_SHARDS)
  const index = process.env.E2E_SHARD_INDEX === undefined ? 1 : Number(process.env.E2E_SHARD_INDEX)
  if (!Number.isInteger(total) || total < 1) {
    console.error(`Unsupported E2E_TOTAL_SHARDS: ${process.env.E2E_TOTAL_SHARDS}`)
    yield* hostSync(() => process.exit(1))
    return
  }
  if (!Number.isInteger(index) || index < 1 || (total > 1 && index > total)) {
    console.error(
      `Unsupported E2E_SHARD_INDEX ${process.env.E2E_SHARD_INDEX} for ${total} shard(s)`
    )
    yield* hostSync(() => process.exit(1))
    return
  }

  let selectedSpecs = specs
  // Any sharded run is split by measured duration (longest-processing-time first)
  // instead of Playwright's --shard, which slices this serial, file-grouped suite
  // by test count and leaves one shard carrying the slow files.
  if (total > 1) {
    if (new Set(specs).size !== specs.length) {
      return yield* Effect.fail(new Error('Duplicate E2E spec in inventory'))
    }
    const bins = Array.from({ length: total }, () => ({ seconds: 0, specs: [] as string[] }))
    const weight = (spec: string): number =>
      measuredSeconds[spec.slice('apps/web/e2e/'.length)] ?? 30
    // Against the e2e build (E2E_SERVER=build), the specs that need the dev server are placed as one
    // unit, so one shard boots a dev server for them and the others never do. The unit also carries
    // the dev server's start, about 100 s on a loaded runner.
    const devServerGroup =
      process.env.E2E_SERVER === 'build'
        ? specs.filter((spec) => E2E_DEV_SERVER_SPECS.includes(spec))
        : []
    const units: { specs: string[]; seconds: number }[] = [
      ...(devServerGroup.length
        ? [
            {
              specs: devServerGroup,
              seconds: 100 + devServerGroup.reduce((sum, s) => sum + weight(s), 0),
            },
          ]
        : []),
      ...specs
        .filter((spec) => !devServerGroup.includes(spec))
        .map((spec) => ({ specs: [spec], seconds: weight(spec) })),
    ]
    const ordered = [...units].toSorted(
      (a, b) =>
        b.seconds - a.seconds || (a.specs[0] < b.specs[0] ? -1 : a.specs[0] > b.specs[0] ? 1 : 0)
    )
    for (const unit of ordered) {
      const bin = bins.reduce((best, candidate) =>
        candidate.seconds < best.seconds ? candidate : best
      )
      bin.specs.push(...unit.specs)
      bin.seconds += unit.seconds
    }
    selectedSpecs = specs.filter((spec) => bins[index - 1].specs.includes(spec))
    if (!selectedSpecs.length) {
      return yield* Effect.fail(new Error(`E2E shard ${index} has no specs`))
    }
  }
  // Keep GitHub annotations and record each test's duration in the job log so
  // future shard assignments can be based on measured work, including retries.
  // ADEA_JUNIT_DIR (set by the CI job) adds a JUnit report per shard, so a fleet qualification run can
  // count the tests that really ran instead of trusting the job's exit status.
  const junitDir = process.env.ADEA_JUNIT_DIR
  const junitEnv = junitDir
    ? { PLAYWRIGHT_JUNIT_OUTPUT_FILE: `${junitDir}/e2e-${index ?? 1}-of-${total ?? 1}.xml` }
    : {}
  const reporterArgs = process.env.CI ? [`--reporter=github,list${junitDir ? ',junit' : ''}`] : []
  // Nothing here used to make Playwright stop. A suite that is broadly broken fails every
  // test at its 90 s timeout twice (CI allows one retry), single-worker and sequential, so on
  // 2026-11-26 shard 1/4 walked past test 209 and was still going when the job's own 60-minute
  // limit killed it -- an hour of a runner slot to learn what the first few failures already
  // said, and it made a 30-minute suite take 84 minutes. --max-failures keeps the signal and
  // drops the grind. Only an already-failed shard stops early; its JUnit marks unrun tests
  // skipped, and other shards keep running. Set ADEA_E2E_MAX_FAILURES=0 for a full failure list.
  const maxFailures = process.env.CI ? (process.env.ADEA_E2E_MAX_FAILURES ?? '5') : undefined
  const maxFailureArgs = maxFailures ? [`--max-failures=${maxFailures}`] : []

  // ADEA_E2E_SPECS names this run's specs, so a Playwright worker can build every app harness they
  // use in one compile (apps/web/e2e/helpers/app-harness-test.ts).
  yield* run(
    'playwright',
    ['test', '--config=playwright.config.ts', ...reporterArgs, ...maxFailureArgs, ...selectedSpecs],
    {
      ...process.env,
      ...junitEnv,
      ADEA_E2E_SPECS: selectedSpecs.join('\n'),
    }
  )
})

runHostSync(mainEffect)
