import { appendFileSync, readFileSync } from 'node:fs'
import {
  mergeRequestChangedPaths,
  pullRequestChangedPaths,
  type ChangedPathsEvent,
} from './ci-changed-paths.ts'
import { fileURLToPath } from 'node:url'

// Selects what the path-sensitive pull-request lanes (the workspace visual lane and the Start host
// lane) must run for a change. The lanes used to be path-filtered at the workflow level, which
// never reports a check on a pull request that touches none of the paths and so cannot be a
// required check. They now always trigger; this selector decides inside the run whether the
// expensive job is applicable, and a gate job reports the result either way.

/** What one lane must run for a change. */
export interface LaneSelection {
  applicable: boolean
  workspace?: boolean
  chat?: boolean
}

const webInputs: readonly RegExp[] = [
  /^apps\/web\//,
  /^packages\//,
  /^scripts\//,
  /^bun\.lock$/,
  /^package\.json$/,
  /^playwright\.config\.ts$/,
  // Build and type configuration shared by every package: a change here can alter what the
  // lanes build or run without touching any path above.
  /^vite\.config\.ts$/,
  /^tsconfig\.base\.json$/,
  /^tsconfig\.json$/,
  /^bunfig\.toml$/,
]

const lanes: Readonly<Record<string, readonly RegExp[]>> = {
  // Only prose documentation is proven irrelevant. Unknown paths, structured
  // specs, SQL, all product code, dependencies and workflow edits still run.
  database: [],
  // The GitLab test lanes (integration, E2E, the Sim frame host and the Cloudflare preview guard)
  // use the same rule: a proven prose-docs-only change skips them, everything else runs them.
  tests: [],
  // E2E drives the web app in a browser: only a change that can reach what the browser loads (the
  // web app, the packages it bundles, scripts, dependencies and shared build configuration) runs
  // its four shards. Desktop-, CLI-, infra- and CI-only changes skip it; integration still runs.
  e2e: [...webInputs],
  visual: [...webInputs, /^\.github\/workflows\/visual-lane\.yml$/],
  host: [
    ...webInputs,
    /^compose\.yml$/,
    /^infra\/postgres\//,
    /^\.github\/workflows\/tanstack-start\.yml$/,
  ],
}

// A pixel suite is skipped only when every changed input is the other suite's own spec or
// baselines. Everything else (shared UI, packages, configuration, the lane itself) can move
// pixels in both suites, so it runs both. The previous selection alternated suites by pull-request
// number parity, which let a regression ride in on a pull request that happened to run the other
// suite.
const visualSuites: Readonly<Record<'workspace' | 'chat', RegExp>> = {
  workspace: /^apps\/web\/e2e\/conventional-workspace\.spec\.ts(-snapshots\/.*)?$/,
  chat: /^apps\/web\/e2e\/chat-view-visual\.spec\.ts(-snapshots\/.*)?$/,
}

// This scheduler only assigns the main E2E suite to shards. The visual lane
// invokes its two pixel specs explicitly, so changing their E2E scheduler or
// weights cannot affect a pixel result. Keep the broader scripts/ input rule
// for every other script rather than hiding unknown script changes.
const visualLaneNonInputs = new Set(['scripts/e2e/e2e-playwright.ts'])

export function selectLane(lane: string, paths: readonly string[]): LaneSelection {
  const inputs = lanes[lane]
  if (!inputs) throw new Error(`Unknown lane: ${lane}`)
  if (lane === 'database' || lane === 'tests') {
    const documentation = /^(?:README\.md|CHANGELOG\.md|LICENSE|NOTICE|docs\/.*\.md)$/
    return { applicable: paths.some((path) => !documentation.test(path)) }
  }
  const relevant = paths.filter(
    (path) =>
      inputs.some((pattern) => pattern.test(path)) &&
      !(lane === 'visual' && visualLaneNonInputs.has(path))
  )
  const selection: LaneSelection = { applicable: relevant.length > 0 }
  if (lane === 'visual') {
    const exclusive = (suite: 'workspace' | 'chat') =>
      relevant.every((path) => visualSuites[suite].test(path))
    selection.workspace = selection.applicable && !exclusive('chat')
    selection.chat = selection.applicable && !exclusive('workspace')
  }
  return selection
}

// Selection that runs everything: dispatches, unsupported events, and any failure to read the
// diff. A selector failure must never turn a required lane into a successful skip.
export function fullSelection(lane: string): LaneSelection {
  return lane === 'visual'
    ? { applicable: true, workspace: true, chat: true }
    : { applicable: true }
}

function main(): void {
  const lane = process.argv[2]
  if (!lanes[lane]) throw new Error(`Usage: ci-lane-selection.ts <${Object.keys(lanes).join('|')}>`)
  let selection = fullSelection(lane)
  // A fleet qualification run (test-suite sets SHADOW_EXPECTED_SHA) qualifies one exact commit, not
  // a change: every suite runs, whatever the pipeline source or the diff says.
  if (process.env['SHADOW_EXPECTED_SHA']) {
    console.warn(`Qualification run: change selection is off; running the full ${lane} lane.`)
  } else if (process.env['GITHUB_EVENT_NAME'] === 'pull_request') {
    try {
      // The event payload is the runner's own file; the changed-path reader validates every
      // ref it reads from it, so the boundary cast only states the shape it already has.
      const event = JSON.parse(
        readFileSync(process.env['GITHUB_EVENT_PATH'] ?? '', 'utf8')
      ) as ChangedPathsEvent
      selection = selectLane(
        lane,
        pullRequestChangedPaths(event, process.env['GITHUB_SHA'], {
          includeHead: lane === 'database',
        })
      )
    } catch {
      console.warn(`::warning::Change detection failed; running the full ${lane} lane.`)
    }
  } else if (process.env['CI_PIPELINE_SOURCE'] === 'merge_request_event') {
    try {
      selection = selectLane(lane, mergeRequestChangedPaths(process.env))
    } catch {
      console.warn(`Change detection failed; running the full ${lane} lane.`)
    }
  }
  const lines = Object.entries(selection).map(([key, value]) => `${key}=${value}`)
  // GitLab jobs read the JSON line below; only GitHub Actions has a step output file.
  if (process.env['GITHUB_OUTPUT']) {
    appendFileSync(process.env['GITHUB_OUTPUT'], `${lines.join('\n')}\n`)
  }
  console.log(JSON.stringify(selection))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
