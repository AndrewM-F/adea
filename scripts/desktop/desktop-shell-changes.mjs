import { appendFileSync, readFileSync } from 'node:fs'
import { pullRequestChangedPaths, pushChangedPaths } from '../ci/ci-changed-paths.mjs'

const desktopPaths = [
  /^apps\/desktop\//,
  /^apps\/web\/vite\.desktop\.config\.ts$/,
  /^apps\/web\/src\/lib\/desktop-[^/]+\.ts$/,
  /^apps\/web\/src\/components\/desktop-[^/]+\.tsx$/,
  /^apps\/web\/src\/components\/workspace-navigation[^/]*\.tsx$/,
  /^apps\/web\/src\/components\/version-dialog\.tsx$/,
  /^packages\/dev-view\/src\/dev-workspace-entry\.tsx$/,
  /^packages\/dev-view\/src\/terminal\/fixture-terminal-pane\.tsx$/,
  /^scripts\/desktop\/desktop-[^/]+\.test\.ts$/,
  /^scripts\/checks\/check-desktop-origins\.mjs$/,
  /^scripts\/checks\/check-desktop-client-browser\.mjs$/,
  /^scripts\/checks\/test-suite-boundary\.test\.ts$/,
  /^scripts\/desktop\/desktop-shell-changes\.mjs$/,
  /^scripts\/ci\/ci-changed-paths\.(mjs|test\.ts)$/,
  /^bun\.lock$/,
  /^\.github\/workflows\/desktop-shell\.yml$/,
]

let desktop = true

try {
  const event = JSON.parse(readFileSync(process.env['GITHUB_EVENT_PATH'], 'utf8'))
  const eventName = process.env['GITHUB_EVENT_NAME']
  if (eventName !== 'pull_request' && eventName !== 'push') throw new Error('Unsupported event')
  const paths =
    eventName === 'pull_request' ? pullRequestChangedPaths(event) : pushChangedPaths(event)
  desktop = paths.some((path) => desktopPaths.some((pattern) => pattern.test(path)))
} catch {
  // A selector failure must not turn a required build into a successful skip.
  console.warn('::warning::Desktop change detection failed; running the full Desktop shell gate.')
}

appendFileSync(process.env['GITHUB_OUTPUT'], `desktop=${desktop}\n`)
console.log(JSON.stringify({ desktop }))
