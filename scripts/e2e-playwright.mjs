import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

import { E2E_DEV_SERVER_SPECS } from './e2e-dev-server-specs.mjs'

// Runs the Playwright half of the E2E lane after scripts/e2e-run.mjs has
// prepared the database, browser, and web build. When the Code Foundry E2E lane
// fans out into shards (E2E_TOTAL_SHARDS > 1), the main spec run is partitioned
// by measured spec duration so each runner executes a slice of the suite against
// its own runner-local database. Without shard variables the invocation is
// unchanged.
const specs = [
  'apps/web/e2e/workspace-guest.spec.ts',
  // The new-workspace creation draft: owner wording in the chat and Dev sidebars (#1264).
  'apps/web/e2e/workspace-creation-owner.spec.ts',
  'apps/web/e2e/workspace-nav.spec.ts',
  'apps/web/e2e/sidebar-resize.spec.ts',
  'apps/web/e2e/cursor-check.spec.ts',
  'apps/web/e2e/dev-view.spec.ts',
  'apps/web/e2e/dev-view-files-tree.spec.ts',
  'apps/web/e2e/dev-add-project.spec.ts',
  // Fresh-install folder picker race (#1506): the Dev add surface and pickDesktopFolder while the
  // shell bridge throws on its first call. In-page bridge, no database.
  'apps/web/e2e/dev-add-project-bridge-fallback.spec.ts',
  'apps/web/e2e/appearance.spec.ts',
  // The lazy theme importer: not requested until a file is chosen, and a
  // superseded, cancelled or failed run stores nothing (#1375).
  'apps/web/e2e/appearance-theme-import.spec.ts',
  'apps/web/e2e/dev-view-permissions.spec.ts',
  'apps/web/e2e/dev-view-terminal.spec.ts',
  'apps/web/e2e/dev-view-runtime-terminal.spec.ts',
  // The pane spec asserts a clean browser console, and its harness page picks
  // up a resource 404 that only manifests in the CI shard (all 13 of its
  // tests failed there on the first CI run while the local lane is green).
  // Keep it on the local lane until that resource is identified.
  // 'apps/web/e2e/dev-view-terminal-pane.spec.ts',
  'apps/web/e2e/chat-transcript-composition.spec.ts',
  'apps/web/e2e/dev-session-chat.spec.ts',
  'apps/web/e2e/desktop-first-run-chat.spec.ts',
  // Direct-session handoff (#1177): mounted proof over the production
  // resolver with fixture transports — own ephemeral harness server,
  // no database, safe in every shard.
  'apps/web/e2e/direct-session-handoff.spec.ts',
  'apps/web/e2e/plugins-loading.spec.ts',
  'apps/web/e2e/workspace-form.spec.ts',
  'apps/web/e2e/workspace-settings.spec.ts',
  'apps/web/e2e/runtime-inventory.spec.ts',
  'apps/web/e2e/dev-browser-pane.spec.ts',
  'apps/web/e2e/workspace-tooltip.spec.ts',
  'apps/web/e2e/workspace-menu.spec.ts',
  'apps/web/e2e/workspace-loading.spec.ts',
  'apps/web/e2e/private-message.spec.ts',
  'apps/web/e2e/desktop-chat-presentation.spec.ts',
  'apps/web/e2e/workspace-navigation-presentation.spec.ts',
  'apps/web/e2e/source-control-app.spec.ts',
  'apps/web/e2e/source-control-shell.spec.ts',
  'apps/web/e2e/usage-app.spec.ts',
  'apps/web/e2e/workspace-updates.spec.ts',
  'apps/web/e2e/workspace-platform-boundary.spec.ts',
  // Synthetic auth-route verification recovery: pending, rate-limit and
  // privacy-preserving errors, with desktop/mobile focus and layout coverage.
  'apps/web/e2e/auth-verification-resend.spec.ts',
  // Actual-authentication coverage for the account-wide directory and inbox
  // routes: real HTTP against the app server and the real database, no route
  // mocks. See the spec header for the coverage-class split it complements.
  'apps/web/e2e/account-directory-auth.spec.ts',
  // Cross-product session journeys (#1223): chat continuity and
  // workspace/project placement over real app routes with isolated
  // fixtures — same actual-authentication class as the account specs.
  'apps/web/e2e/chat-continuity.spec.ts',
  'apps/web/e2e/workspace-project-placement.spec.ts',
  // Agent edit revisions (#1213): stale-open conflict, partial multi-step save and
  // refetch resume for the revision-guarded presentation/placement/profile save.
  'apps/web/e2e/agent-edit-revision.spec.ts',
  // Several conversations with one Agent (Pi Durable REQ 060): New conversation starts a
  // distinct named topic beside the default lane, over real routes with no mocks.
  'apps/web/e2e/agent-topics.spec.ts',
  // Lead model-role choices (#1211): the requested-reference picker, composer carry-through and
  // the mismatch refusal, mounted over module-only fixtures that need no host inputs.
  'apps/web/e2e/lead-role-choices.spec.ts',
  // Lead payer journey (#1211): the same module-only fixture class.
  'apps/web/e2e/lead-payer-journey.spec.ts',
  // Fresh-install Agent models section (#1506): the real LeadModelPane over an in-page fake of its
  // model, credential and lead routes. No database.
  'apps/web/e2e/lead-model-pane.spec.ts',
  // Addressed-turn client UI (#1179): qualified Agents, addressing mode, committed order, cancel,
  // lost-response retry and reconnect, mounted over an in-page stand-in for the routes (no host inputs).
  'apps/web/e2e/group-addressing.spec.ts',
  'apps/web/e2e/transcript-day-divider.spec.ts',
  // Archive and reopen of optional workspaces (#1175): the real shell end to end, and the
  // targeted settings harness for the confirmation, refusal and retry cases.
  'apps/web/e2e/workspace-archive-lifecycle.spec.ts',
  'apps/web/e2e/workspace-archive-settings.spec.ts',
  // Real-backend Home readiness (#1214): Home and a blank workspace provision one structural lead
  // each with no model call, Home refuses deletion, and without an approved machine the lead stays
  // blocked with no hosted model-connections fallback. No route mocks; needs the E2E database.
  'apps/web/e2e/home-readiness-real.spec.ts',
  // The production shell's Agents entry (#1214): provisions the lead once and keeps the roster
  // usable, over a mocked workspace API with no model-connections route. No database.
  'apps/web/e2e/workspace-lead-entry.spec.ts',
  // Before-key readiness and key-revoke no-fallback (#1214, #1211) on the machine-relay path: the
  // real Provider keys and Agent models sections over the production relay client and a fake
  // machine and provider. No database.
  'apps/web/e2e/lead-readiness-machine.spec.ts',
  // One RuntimeSession across Agent view and Dev view (#1173): the real Threads sidebar opens a lead
  // turn's session in the real Dev session chat; its terminal toggle keeps it; reads start nothing.
  // In-page fakes only. No database.
  'apps/web/e2e/agent-dev-same-session.spec.ts',
  // Cancel job on one child from the Dev view session (#1177): the real handoff controls with the
  // child cancel wired; only the asked child is sent, never twice. In-page fakes only. No database.
  'apps/web/e2e/dev-child-cancel.spec.ts',
  // Real-backend deep link (#1267, receipt 1725): a `?workspace=` link selects its
  // target and a revisit by the same ID selects it again. No route mocks.
  'apps/web/e2e/workspace-deeplink-real.spec.ts',
  // History tab (#716): prompts with reply summaries, search and its accessible
  // names, and paging across the 1,000-event window, mounted over module-only
  // fixtures that need no host inputs.
  'apps/web/e2e/history-pane.spec.ts',
  // Hosted Agent Sim host embed: initial offline, online recovery, configuration changes and the
  // channel-nonce fencing in a real browser, over its own local fixture server (no host inputs).
  'apps/web/e2e/hosted-agent-sim.spec.ts',
  // App Library navigation and field preservation, browser-mounted: the real App Library page and the
  // real navigation rules, with the shell reduced to signals (no router, no native surface).
  'apps/web/e2e/app-library-navigation-mount.spec.ts',
  // App Library on the real route: history steps for opening an app and enabling in place, over mocked
  // workspace APIs (no database).
  'apps/web/e2e/app-library-history.spec.ts',
]

const total = process.env.E2E_TOTAL_SHARDS === undefined ? 1 : Number(process.env.E2E_TOTAL_SHARDS)
const index = process.env.E2E_SHARD_INDEX === undefined ? 1 : Number(process.env.E2E_SHARD_INDEX)
if (!Number.isInteger(total) || total < 1) {
  console.error(`Unsupported E2E_TOTAL_SHARDS: ${process.env.E2E_TOTAL_SHARDS}`)
  process.exit(1)
}
if (!Number.isInteger(index) || index < 1 || (total > 1 && index > total)) {
  console.error(`Unsupported E2E_SHARD_INDEX ${process.env.E2E_SHARD_INDEX} for ${total} shard(s)`)
  process.exit(1)
}
// Whole-file wall seconds on the GitLab tests runners (Docker linux-arm64 on the Mac), from the
// four-shard run in pipeline 3049661125. Each value is the gap between consecutive test
// completions in the list reporter's timestamped log, so it includes retries, hooks and the
// pauses between tests, rounded up per file; the first file of each shard also carries the web
// server start. direct-session-handoff, lead-role-choices and lead-payer-journey are estimates
// for their bundled harness (helpers/bundled-harness-server.ts), which replaced a per-test
// dev-server page load of several seconds. A new spec gets a conservative estimate until a later
// run supplies data; weights affect placement only, never which specs execute.
const measuredSeconds = {
  'account-directory-auth.spec.ts': 31,
  'agent-dev-same-session.spec.ts': 11,
  'agent-edit-revision.spec.ts': 30,
  'agent-topics.spec.ts': 14,
  'app-library-history.spec.ts': 27,
  'app-library-navigation-mount.spec.ts': 7,
  'appearance-theme-import.spec.ts': 11,
  'appearance.spec.ts': 130,
  'auth-verification-resend.spec.ts': 7,
  'chat-continuity.spec.ts': 8,
  'chat-transcript-composition.spec.ts': 13,
  'cursor-check.spec.ts': 13,
  'desktop-chat-presentation.spec.ts': 1,
  'desktop-first-run-chat.spec.ts': 7,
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

let selectedSpecs = specs
// Any sharded run is split by measured duration (longest-processing-time first)
// instead of Playwright's --shard, which slices this serial, file-grouped suite
// by test count and leaves one shard carrying the slow files.
if (total > 1) {
  if (new Set(specs).size !== specs.length) throw new Error('Duplicate E2E spec in inventory')
  // Shard 1 also runs the event-listener probe below, in the same Playwright run.
  const bins = Array.from({ length: total }, (_, i) => ({ seconds: i === 0 ? 15 : 0, specs: [] }))
  const weight = (spec) => measuredSeconds[spec.slice('apps/web/e2e/'.length)] ?? 30
  // Against the e2e build (E2E_SERVER=build), the specs that need the dev server are placed as one
  // unit, so one shard boots a dev server for them and the others never do. The unit also carries
  // the dev server's start, about 100 s on a loaded runner.
  const devServerGroup =
    process.env.E2E_SERVER === 'build'
      ? specs.filter((spec) => E2E_DEV_SERVER_SPECS.includes(spec))
      : []
  const units = [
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
  const ordered = units.toSorted(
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
  if (!selectedSpecs.length) throw new Error(`E2E shard ${index} has no specs`)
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

// The event-listener regression probe is one test in conventional-workspace.spec.ts. It runs once
// (on shard 1 when sharded), in the same Playwright run as the slice, selected by its line so the
// rest of that spec stays out. A second run would start the web server again for one test.
const probeSpec = 'apps/web/e2e/conventional-workspace.spec.ts'
const probeTitle = 'repeated Chat and Library transitions release workspace event listeners'
function probeLocation() {
  const lines = readFileSync(probeSpec, 'utf8').split('\n')
  const line = lines.findIndex((text) => text.includes(`test('${probeTitle}'`))
  if (line < 0) throw new Error(`${probeSpec} has no test named "${probeTitle}"`)
  return `${probeSpec}:${line + 1}`
}
const probe = total === 1 || index === 1 ? [probeLocation()] : []

function run(command, args, env) {
  const result = spawnSync(command, args, { stdio: 'inherit', env })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed with exit code ${result.status}`)
  }
}

// ADEA_E2E_SPECS names this run's specs, so a Playwright worker can build every app harness they
// use in one compile (apps/web/e2e/helpers/app-harness-test.ts).
run(
  'playwright',
  ['test', '--config=playwright.config.ts', ...reporterArgs, ...selectedSpecs, ...probe],
  { ...process.env, ...junitEnv, ADEA_E2E_SPECS: selectedSpecs.join('\n') }
)
