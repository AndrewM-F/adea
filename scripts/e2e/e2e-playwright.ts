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

// Seconds each spec file's tests take on the GitLab tests runners: the sum of its test durations in the
// JUnit reports of the four Adea e2e shards, averaged over the release rounds 3235760941 and
// 3244536983 (Dec 2026) and rounded up. It leaves out the shard's own setup, which every shard has.
// Specs that only the test-suite overlay adds (tour/, plugins-*, desktop-voice*) are listed too,
// because the release rounds run them. A spec without an entry counts as 30 s until a later run
// supplies data; weights affect placement only, never which specs execute.
const measuredSeconds: Record<string, number> = {
  'account-directory-auth.spec.ts': 17,
  'agent-dev-same-session.spec.ts': 2,
  'agent-edit-revision.spec.ts': 13,
  'agent-session-dev.spec.ts': 1,
  'agent-topics.spec.ts': 7,
  'agent-view-a11y-audit.spec.ts': 158,
  'agent-view-approvals.spec.ts': 19,
  'agent-view-keep-alive.spec.ts': 2,
  'agent-view-local.spec.ts': 140,
  'agent-view-streaming-performance.spec.ts': 11,
  'app-frame-focus.spec.ts': 1,
  'app-library-history.spec.ts': 11,
  'app-library-navigation-mount.spec.ts': 2,
  'appearance-popover.spec.ts': 54,
  'appearance-theme-import.spec.ts': 5,
  'appearance.spec.ts': 141,
  'auth-verification-resend.spec.ts': 2,
  'bundled-harness-styles.spec.ts': 29,
  'chat-canvas.spec.ts': 298,
  'chat-continuity.spec.ts': 9,
  'chat-transcript-composition.spec.ts': 8,
  'chat-view-visual.spec.ts': 21,
  'chat-view.spec.ts': 71,
  'composer-menu-stability.spec.ts': 6,
  'conventional-workspace.spec.ts': 410,
  'cursor-check.spec.ts': 6,
  'desktop-auth-complete.spec.ts': 3,
  'desktop-chat-presentation.spec.ts': 1,
  'desktop-dev-no-runtime.spec.ts': 8,
  'desktop-first-run-chat.spec.ts': 1,
  'desktop-first-run-entry.spec.ts': 2,
  'desktop-first-run-fit.spec.ts': 6,
  'desktop-menus-fit.spec.ts': 22,
  'desktop-palette-flow.spec.ts': 5,
  'desktop-real-runtime-keyring.spec.ts': 20,
  'desktop-real-runtime.spec.ts': 179,
  'desktop-start-surface.spec.ts': 2,
  'desktop-voice-conversation.spec.ts': 13,
  'desktop-voice.spec.ts': 20,
  'desktop-window-fit.spec.ts': 6,
  'dev-add-project-bridge-fallback.spec.ts': 2,
  'dev-add-project.spec.ts': 39,
  'dev-browser-pane.spec.ts': 45,
  'dev-child-cancel.spec.ts': 1,
  'dev-editor-preferences.spec.ts': 19,
  'dev-files-window.spec.ts': 6,
  'dev-resources-sheet.spec.ts': 15,
  'dev-session-chat.spec.ts': 13,
  'dev-sidebar-scale.spec.ts': 12,
  'dev-source-control-gitlab.spec.ts': 2,
  'dev-source-control-pane.spec.ts': 4,
  'dev-view-a11y-certification.spec.ts': 28,
  'dev-view-files-tree.spec.ts': 5,
  'dev-view-permissions.spec.ts': 13,
  'dev-view-runtime-terminal.spec.ts': 14,
  'dev-view-terminal-pane.spec.ts': 26,
  'dev-view-terminal-webgl.spec.ts': 14,
  'dev-view-terminal.spec.ts': 6,
  'dev-view.spec.ts': 77,
  'device-local-agent-view-switch.spec.ts': 2,
  'direct-session-handoff.spec.ts': 23,
  'group-addressing.spec.ts': 43,
  'group-audience.spec.ts': 24,
  'history-pane.spec.ts': 18,
  'home-readiness-real.spec.ts': 24,
  'hosted-agent-sim.spec.ts': 56,
  'installed-optional-view-rows.spec.ts': 20,
  'keyboard-shortcuts.spec.ts': 30,
  'lead-model-pane.spec.ts': 8,
  'lead-model-picker-fit.spec.ts': 4,
  'lead-payer-journey.spec.ts': 8,
  'lead-readiness-machine.spec.ts': 5,
  'lead-role-choices.spec.ts': 7,
  'lead-turn-controls.spec.ts': 2,
  'message-composer.spec.ts': 3,
  'native-session-inventory-auth-rotation.spec.ts': 35,
  'native-session-inventory-caller.spec.ts': 5,
  'native-session-inventory.spec.ts': 2,
  'plugins-catalog.spec.ts': 3,
  'plugins-loading.spec.ts': 1,
  'plugins-skills-states.spec.ts': 9,
  'plugins-skills-web.spec.ts': 4,
  'plugins-skills.spec.ts': 25,
  'private-message.spec.ts': 2,
  'remote-access.spec.ts': 11,
  'remote-child-dev.spec.ts': 2,
  'repo-registry-panel.spec.ts': 2,
  'root-states.spec.ts': 1,
  'runtime-inventory.spec.ts': 43,
  'settings-search.spec.ts': 11,
  'sidebar-resize.spec.ts': 3,
  'source-control-app.spec.ts': 105,
  'source-control-shell.spec.ts': 38,
  'task-board-accessibility.spec.ts': 17,
  'task-board-refetch-resilience.spec.ts': 8,
  'tour/conversations.spec.ts': 106,
  'tour/keyboard.spec.ts': 22,
  'tour/routes.spec.ts': 8,
  'tour/settings.spec.ts': 85,
  'tour/surfaces.spec.ts': 58,
  'tour/views.spec.ts': 39,
  'tour/workspaces.spec.ts': 26,
  'transcript-day-divider.spec.ts': 1,
  'usage-app.spec.ts': 7,
  'workspace-accent-selector.spec.ts': 5,
  'workspace-archive-lifecycle.spec.ts': 19,
  'workspace-archive-settings.spec.ts': 27,
  'workspace-creation-owner.spec.ts': 7,
  'workspace-deeplink-real.spec.ts': 7,
  'workspace-deletion.spec.ts': 4,
  'workspace-empty.spec.ts': 1,
  'workspace-form.spec.ts': 6,
  'workspace-guest.spec.ts': 16,
  'workspace-invitation-preview.spec.ts': 3,
  'workspace-lead-entry.spec.ts': 25,
  'workspace-lead-setup.spec.ts': 7,
  'workspace-loading.spec.ts': 1,
  'workspace-menu.spec.ts': 1,
  'workspace-nav.spec.ts': 8,
  'workspace-navigation-presentation.spec.ts': 26,
  'workspace-navigation-race.spec.ts': 3,
  'workspace-persistence-multitab.spec.ts': 7,
  'workspace-platform-boundary.spec.ts': 1,
  'workspace-portable-settings.spec.ts': 16,
  'workspace-profile-photo.spec.ts': 4,
  'workspace-project-placement.spec.ts': 9,
  'workspace-reorder.spec.ts': 8,
  'workspace-selection-deep-links.spec.ts': 18,
  'workspace-settings-flow-real.spec.ts': 13,
  'workspace-settings.spec.ts': 69,
  'workspace-tooltip.spec.ts': 6,
  'workspace-updates.spec.ts': 33,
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
