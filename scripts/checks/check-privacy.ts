// Privacy guard (docs/privacy.md): Adea ships no telemetry, analytics or crash reporting, contacts
// only the hosts docs/privacy.md lists, and reads another tool's sign-in only where that page says.
// Part of `bun run lint`, so ready merge request checks run it. A failure names the file and line; the fix
// is either to drop the call or, when it is needed, to list it on docs/privacy.md in the same change.
import { Effect } from 'effect'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'

const root = join(import.meta.dir, '../..')

/** Analytics, crash-reporting, session-replay and tracing-export SDKs no package may depend on. */
export const FORBIDDEN_DEPENDENCIES: readonly RegExp[] = [
  /posthog/,
  /^@sentry\//,
  /^sentry-/,
  /^@?segment(io)?\b|^@segment\//,
  /^analytics-node$|^@analytics\//,
  /mixpanel/,
  /amplitude/,
  /rudder(stack)?/,
  /^dd-trace$|^@datadog\//,
  /^newrelic$|^@newrelic\//,
  /bugsnag/,
  /rollbar/,
  /logrocket/,
  /fullstory/,
  /hotjar/,
  /^@vercel\/(analytics|speed-insights)$/,
  /^heap(-api)?$|^@heap\//,
  /statsig/,
  /launchdarkly/,
  /growthbook/,
  /^@opentelemetry\/(sdk-|exporter-|auto-instrumentations)/,
  /honeycomb/,
  /^@axiomhq\//,
  /plausible/,
  /umami/,
  /google-analytics|^ga-4|^react-ga|gtag/,
  /^@?firebase\/analytics$/,
  /applicationinsights/,
  /elastic-apm/,
  /^@highlight-run\//,
  /openreplay/,
  /smartlook/,
  /aptabase/,
  /countly/,
  /matomo/,
  /^@?microsoft\/clarity/,
  /^expo-insights$/,
  /^@?raygun/,
  /^@?honeybadger/,
  /^@?trackjs/,
]

/** Calls that only exist to report on the person: no shipped file may contain them. */
export const FORBIDDEN_SOURCE: readonly { pattern: RegExp; why: string }[] = [
  { pattern: /\bsendBeacon\s*\(/, why: 'navigator.sendBeacon is a telemetry channel' },
  { pattern: /\/api\/telemetry\b/, why: 'Adea has no telemetry route' },
  {
    pattern: /google\.com\/s2\/favicons|gstatic\.com\/faviconV2/,
    why: 'a favicon service sees what is browsed',
  },
  {
    pattern:
      /cdn\.simpleicons\.org|logo\.clearbit\.com|icons\.duckduckgo\.com|unavatar\.io|icon\.horse|besticon/,
    why: 'an icon service sees what is browsed',
  },
  { pattern: /cloudflareinsights|\/cdn-cgi\/rum/, why: 'Cloudflare Web Analytics is analytics' },
  { pattern: /uploadToServer\s*:\s*true/, why: 'crash reports never upload' },
  {
    pattern: /\b(posthog|mixpanel|amplitude|sentry)\s*\.\s*(init|capture|track|identify)\s*\(/i,
    why: 'analytics or crash SDK call',
  },
]

/** Another tool's sign-in or secret store; reading one is listed on docs/privacy.md. */
export const CREDENTIAL_READS =
  /\.credentials\.json|Claude Code-credentials|state\.vscdb|['"/.]auth\.json|Cookies\.binarycookies|find-generic-password|['"]auth['"],\s*['"]token['"]|--show-token|\.aws\/credentials|\.docker\/config\.json|\.config\/gh\/hosts\.yml|\.netrc\b/

/** Shipped source: what the desktop app and the Adea cloud run. */
const SOURCE_ROOTS = ['apps/web/src', 'apps/web/start', 'apps/desktop/shell/src', 'packages']
const EXTRA_SOURCE = ['apps/web/cloudflare.config.ts', 'apps/desktop/scripts/cloud-config.ts']
const NOT_SHIPPED =
  /(^|\/)(tests?|__tests__|fixtures|test-fixtures|e2e|stories|scripts|docs|node_modules|dist)\/|\.(test|spec|stories|e2e)\.|(^|\/)apps\/web\/start\/(acceptance|browser)|routeTree\.gen\.ts$/
const SOURCE_FILE = /\.(ts|tsx|mts|js|mjs|cjs|html)$/
const URL_HOST = /\b(?:https?|wss?):\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi
const RESERVED_HOST = /(^|\.)(example(\.com|\.org|\.net)?|invalid|localhost|test|local)$/

export type Finding = { file: string; line: number; message: string }

const trackedFilesEffect = Effect.gen(function* () {
  const run = yield* hostSync(() => Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root }))
  if (run.exitCode !== 0)
    return yield* Effect.fail(new HostOperationFailure(new Error('git ls-files failed')))
  return new TextDecoder().decode(run.stdout).split('\0').filter(Boolean)
})

const read = (file: string) => readFileSync(join(root, file), 'utf8')
const readEffect = (file: string) => hostSync(() => read(file))

const isComment = (line: string) => /^\s*(\/\/|\/?\*|#|<!--)/.test(line)

/** The hosts and the credential-reading files docs/privacy.md lists. */
export function readPrivacyPage(text: string): { hosts: Set<string>; readers: Set<string> } {
  const hosts = new Set<string>()
  const readers = new Set<string>()
  const section = (heading: string) => {
    const start = text.indexOf(`## ${heading}`)
    if (start < 0) return ''
    const end = text.indexOf('\n## ', start + 3)
    return text.slice(start, end < 0 ? undefined : end)
  }
  for (const row of section('Hosts Adea contacts').split('\n')) {
    const host = row.match(/^\|\s*`([a-z0-9.-]+)`\s*\|/)?.[1]
    if (host) hosts.add(host)
  }
  for (const row of section("Other tools' files Adea reads").split('\n')) {
    if (!row.startsWith('|')) continue
    for (const match of row.matchAll(/`([^`]+\.(?:ts|tsx|mjs|js))`/g)) readers.add(match[1]!)
  }
  return { hosts, readers }
}

export function checkDependencies(manifests: readonly { file: string; text: string }[]): Finding[] {
  const findings: Finding[] = []
  for (const { file, text } of manifests) {
    let manifest: Record<string, unknown>
    try {
      manifest = JSON.parse(text) as Record<string, unknown>
    } catch {
      continue
    }
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      const deps = manifest[field]
      if (!deps || typeof deps !== 'object') continue
      for (const name of Object.keys(deps)) {
        if (FORBIDDEN_DEPENDENCIES.some((pattern) => pattern.test(name)))
          findings.push({
            file,
            line: Math.max(1, text.split('\n').findIndex((line) => line.includes(`"${name}"`)) + 1),
            message: `${field} names ${name}, an analytics, crash or tracing SDK`,
          })
      }
    }
  }
  return findings
}

export function checkSource(
  sources: readonly { file: string; text: string }[],
  page: { hosts: ReadonlySet<string>; readers: ReadonlySet<string> }
): Finding[] {
  const findings: Finding[] = []
  for (const { file, text } of sources) {
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      const at = { file, line: index + 1 }
      for (const rule of FORBIDDEN_SOURCE)
        if (rule.pattern.test(line)) findings.push({ ...at, message: rule.why })
      if (isComment(line)) return
      for (const match of line.matchAll(URL_HOST)) {
        const host = match[1]!.toLowerCase().replace(/\.$/, '')
        if (RESERVED_HOST.test(host) || page.hosts.has(host)) continue
        findings.push({ ...at, message: `${host} is not listed in docs/privacy.md` })
      }
      if (CREDENTIAL_READS.test(line) && !page.readers.has(file))
        findings.push({
          ...at,
          message: "reads another tool's sign-in; list this file in docs/privacy.md",
        })
    })
  }
  return findings
}

/** Where the desktop shell starts child processes (#319). */
const CHILD_PROCESS_ROOT = 'apps/desktop/shell/src/'
const STARTS_CHILD = /from 'node:child_process'|\bBun\.spawn(Sync)?\(/
const USES_OPT_OUT = /\bwithTelemetryOptOut\(/

/**
 * Desktop files that start a child process without `withTelemetryOptOut`
 * (apps/desktop/shell/src/telemetry-opt-out.ts), each with the reason it needs none. Any other
 * file that starts one must pass the opt-out: a third-party program Adea runs on its own must not
 * send its vendor telemetry. A new file lands here only with a reason a reviewer can check.
 */
export const CHILD_PROCESS_EXEMPT: Readonly<Record<string, string>> = {
  // Operating-system tools: none sends telemetry.
  'apps/desktop/shell/src/app-bundle-icon.ts': 'sips and plutil',
  'apps/desktop/shell/src/app-relaunch.ts': 'relaunches Adea itself',
  'apps/desktop/shell/src/bun/index.ts': 'pgrep, open and lsof',
  'apps/desktop/shell/src/cli/secret-store.ts': 'secret-tool (libsecret)',
  'apps/desktop/shell/src/cli/service.ts': 'launchctl, systemctl or schtasks',
  'apps/desktop/shell/src/cli/update.ts': 'tar, to unpack the downloaded adea CLI',
  'apps/desktop/shell/src/commands.ts': 'open or xdg-open',
  'apps/desktop/shell/src/desktop-permissions.ts': 'open and osascript permission probes',
  'apps/desktop/shell/src/dev-pull.ts': 'git, in development builds only',
  'apps/desktop/shell/src/dev-runtime/browser/cookie-sources.ts': 'security and secret-tool',
  'apps/desktop/shell/src/dev-runtime/browser/lane-cookie-cipher.ts': 'PowerShell DPAPI',
  'apps/desktop/shell/src/dev-runtime/browser/register.ts':
    'xcrun simctl and adb availability probes',
  'apps/desktop/shell/src/dev-runtime/devices/engine.ts':
    'xcrun simctl, adb and emulator, for a device the person starts',
  'apps/desktop/shell/src/dev-runtime/discovery/source.ts': 'security (whether a sign-in exists)',
  'apps/desktop/shell/src/dev-runtime/files/path-find.ts': 'ripgrep',
  'apps/desktop/shell/src/dev-runtime/files/register.ts': 'ripgrep',
  'apps/desktop/shell/src/dev-runtime/resources/capped-command.ts': 'ps, lsof and similar',
  'apps/desktop/shell/src/dev-runtime/resources/process-footprint.ts': 'grep of /proc',
  'apps/desktop/shell/src/dev-runtime/resources/sample-processes.ts': 'ps',
  'apps/desktop/shell/src/dev-runtime/skills/preview.ts': 'git',
  'apps/desktop/shell/src/dev-runtime/terminal/launch-credential-windows.ts':
    'a PowerShell pipe helper',
  'apps/desktop/shell/src/dev-runtime/terminal/launch-credential.ts': 'mkfifo',
  'apps/desktop/shell/src/dev-runtime/vault.ts': 'security',
  'apps/desktop/shell/src/dev-runtime/worktrees/git-run.ts': 'git',
  'apps/desktop/shell/src/flatpak-host.ts':
    'sh and kill, and flatpak-spawn with the environment its caller gave',
  'apps/desktop/shell/src/folder-picker.ts': 'osascript, zenity, kdialog or python3 GTK choosers',
  'apps/desktop/shell/src/gitbutler/host.ts': 'open -a GitButler, when the person clicks Open',
  'apps/desktop/shell/src/herdr-core/askpass.ts': 'the ssh askpass helper',
  'apps/desktop/shell/src/pi-device/direct-listener.ts': 'tailscale ip, read locally',
  'apps/desktop/shell/src/pi-device/host-id.ts': 'ioreg or reg, to read the OS machine id',
  'apps/desktop/shell/src/process-alive.ts': 'ps and kill, from inside a Flatpak',
  'apps/desktop/shell/src/shell-exit.ts': 'ps',
  'apps/desktop/shell/src/supervision/capture.ts': 'ps or PowerShell process queries',
  'apps/desktop/shell/src/system-theme.ts': 'gsettings',
  'apps/desktop/shell/src/url-scheme.ts': 'xdg-mime and reg',
  'apps/desktop/shell/src/window-capture.ts': 'screencapture, hyprshot or ImageMagick import',
  'apps/desktop/shell/src/windows-owner-acl.ts': 'icacls',
  // Adea's own programs: they send no telemetry (docs/privacy.md).
  'apps/desktop/shell/src/cortana-add-on/host.ts': 'Cortana',
  'apps/desktop/shell/src/dev-runtime/browser/chrome-pipe.ts':
    'headless Chrome, with background networking turned off by its flags',
  'apps/desktop/shell/src/dev-runtime/browser/webview-host.ts': "Adea's webview host",
  'apps/desktop/shell/src/herdr-core/machines.ts': 'Herdr Core and ssh',
  'apps/desktop/shell/src/herdr-core/transport.ts': 'Herdr Core',
  'apps/desktop/shell/src/pi-device/host.ts': 'the Pi host',
  'apps/desktop/shell/src/pi-device/legacy-host.ts': 'the Pi host',
  'apps/desktop/shell/src/supervision/process-adapter.ts': "Adea's supervised components",
  // What the person starts runs under the person's own settings, as in their own terminal.
  'apps/desktop/shell/src/dev-runtime/discovery/login-path.ts': "the person's login shell",
  'apps/desktop/shell/src/dev-runtime/harness/acp-stdio-driver.ts':
    "a harness session the person starts (Goose's opt-out is its childEnv)",
  'apps/desktop/shell/src/dev-runtime/harness/claude-stream-driver.ts':
    'a Claude session the person starts',
  'apps/desktop/shell/src/dev-runtime/worktrees/bootstrap.ts':
    "the project's own setup commands for a new worktree",
}

/**
 * Every desktop file that starts a child process passes the telemetry opt-out or is listed in
 * `exempt` with its reason, and every listed file still starts one and does not also pass it.
 */
export function checkChildProcesses(
  sources: readonly { file: string; text: string }[],
  exempt: Readonly<Record<string, string>> = CHILD_PROCESS_EXEMPT
): Finding[] {
  const findings: Finding[] = []
  const seen = new Set<string>()
  for (const { file, text } of sources) {
    if (!file.startsWith(CHILD_PROCESS_ROOT)) continue
    const starts = STARTS_CHILD.test(text)
    const listed = Object.hasOwn(exempt, file)
    if (listed) seen.add(file)
    if (!starts) {
      if (listed)
        findings.push({
          file,
          line: 1,
          message: 'starts no child process; drop it from CHILD_PROCESS_EXEMPT',
        })
      continue
    }
    const passes = USES_OPT_OUT.test(text)
    if (passes && listed)
      findings.push({
        file,
        line: 1,
        message: 'passes the opt-out; drop it from CHILD_PROCESS_EXEMPT',
      })
    if (!passes && !listed) {
      const line = text.split('\n').findIndex((entry) => STARTS_CHILD.test(entry)) + 1
      findings.push({
        file,
        line: Math.max(1, line),
        message:
          'starts a child process without withTelemetryOptOut; pass it, or list this file in CHILD_PROCESS_EXEMPT with the reason',
      })
    }
  }
  for (const file of Object.keys(exempt))
    if (!seen.has(file))
      findings.push({
        file: 'scripts/checks/check-privacy.ts',
        line: 1,
        message: `${file} is not shipped desktop source`,
      })
  return findings
}

/** The Worker deploy configs, as the deploy reads them. */
export type WorkerConfig = { file: string; config: unknown }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const field = (object: Record<string, unknown>, snake: string, camel: string) =>
  object[snake] ?? object[camel]

/**
 * A Worker keeps only its console diagnostics: no invocation logs (country, headers and full URL
 * per request), no traces, query strings redacted, and nothing exported. Reads both spellings,
 * wrangler's snake_case and cf/config's camelCase.
 */
export function checkWorkerLogging(configs: readonly WorkerConfig[]): Finding[] {
  const findings: Finding[] = []
  for (const { file, config } of configs) {
    const fail = (message: string) => findings.push({ file, line: 1, message })
    if (!isObject(config)) {
      fail('could not read the Worker config')
      continue
    }
    if (config.logpush === true) fail('Logpush exports request logs')
    for (const key of ['tail_consumers', 'tailConsumers', 'streaming_tail_consumers'])
      if (Array.isArray(config[key]) && config[key].length > 0)
        fail(`${key} sends every request to another Worker`)
    const observability = config.observability
    if (observability === undefined) {
      fail('observability is unset, so Cloudflare keeps invocation logs; turn them off')
      continue
    }
    if (!isObject(observability)) continue
    if (observability.enabled === false) continue
    const logs = observability.logs
    if (!isObject(logs) || field(logs, 'invocation_logs', 'invocationLogs') !== false)
      fail('invocation logs must be off (logs.invocation_logs: false)')
    if (isObject(logs) && Array.isArray(logs.destinations) && logs.destinations.length > 0)
      fail('logs.destinations exports request logs')
    const traces = observability.traces
    if (!isObject(traces) || traces.enabled !== false)
      fail('traces must be off (traces.enabled: false)')
    if (isObject(traces) && Array.isArray(traces.destinations) && traces.destinations.length > 0)
      fail('traces.destinations exports traces')
    if (field(observability, 'redact_query_string', 'redactQueryString') !== true)
      fail('query strings must be redacted (redact_query_string: true)')
  }
  return findings
}

/** JSONC as wrangler reads it: comments and trailing commas allowed. */
export function parseJsonc(text: string): unknown {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (char === '"') {
      const end = text.slice(i).match(/^"(?:[^"\\]|\\.)*"/)?.[0] ?? '"'
      out += end
      i += end.length - 1
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else if (char === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1
      if (i === 0) break
    } else out += char
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

const workerConfigsEffect = Effect.gen(function* () {
  const { default: cloudflare } = yield* hostNative(
    () => import('../../apps/web/cloudflare.config.ts')
  )
  const deployed = yield* hostNative(async () =>
    cloudflare({ isPreview: false, mode: 'production' })
  )
  const { createSimHostDeploymentConfig } = yield* hostNative(
    () => import('../build/write-sim-host-wrangler-config.ts')
  )
  const wrangler = yield* readEffect('apps/web/wrangler.jsonc')
  return yield* hostSync((): WorkerConfig[] => [
    { file: 'apps/web/wrangler.jsonc', config: parseJsonc(wrangler) },
    { file: 'apps/web/cloudflare.config.ts', config: deployed.worker },
    {
      file: 'scripts/build/write-sim-host-wrangler-config.ts',
      // Placeholder inputs: only the observability block matters here.
      config: createSimHostDeploymentConfig({
        CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
        SIM_EXPORT_PREFIX: 'privacy-check',
      }),
    },
  ])
})

export const mainEffect = Effect.gen(function* () {
  const files = yield* trackedFilesEffect
  const page = readPrivacyPage(yield* readEffect('docs/privacy.md'))
  const manifests = yield* hostSync(() =>
    files
      .filter((file) => file === 'package.json' || /(^|\/)package\.json$/.test(file))
      .filter((file) => !/(^|\/)(fixtures|test-fixtures|node_modules)\//.test(file))
      .map((file) => ({ file, text: read(file) }))
  )
  const sources = yield* hostSync(() =>
    files
      .filter(
        (file) =>
          EXTRA_SOURCE.includes(file) ||
          (SOURCE_ROOTS.some((dir) => file.startsWith(`${dir}/`)) &&
            SOURCE_FILE.test(file) &&
            !NOT_SHIPPED.test(file))
      )
      .map((file) => ({ file, text: read(file) }))
  )
  const findings = [
    ...checkDependencies(manifests),
    ...checkSource(sources, page),
    ...checkChildProcesses(sources),
    ...checkWorkerLogging(yield* workerConfigsEffect),
  ]
  for (const reader of page.readers)
    if (!files.includes(reader))
      findings.push({ file: 'docs/privacy.md', line: 1, message: `${reader} does not exist` })
  for (const finding of findings)
    console.error(`${finding.file}:${finding.line}: ${finding.message}`)
  if (findings.length > 0) {
    console.error(`check:privacy: ${findings.length} finding(s); see docs/privacy.md`)
    return 1
  }
  console.log(
    `check:privacy: ${sources.length} source files and ${manifests.length} manifests match docs/privacy.md`
  )
  return 0
})

export function main(): Promise<number> {
  return runHostEffect(mainEffect)
}

if (import.meta.main) {
  let code = 1
  await runHostMain(
    mainEffect.pipe(
      Effect.map((exit) => {
        code = exit
      })
    )
  )
  process.exit(process.exitCode ?? code)
}
