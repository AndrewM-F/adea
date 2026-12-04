// Privacy guard (docs/privacy.md): Adea ships no telemetry, analytics or crash reporting, contacts
// only the hosts docs/privacy.md lists, and reads another tool's sign-in only where that page says.
// Part of `bun run lint`, so ready merge request checks run it. A failure names the file and line; the fix
// is either to drop the call or, when it is needed, to list it on docs/privacy.md in the same change.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')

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
const EXTRA_SOURCE = ['apps/web/cloudflare.config.ts', 'apps/desktop/scripts/cloud-config.mjs']
const NOT_SHIPPED =
  /(^|\/)(tests?|__tests__|fixtures|test-fixtures|e2e|stories|scripts|docs|node_modules|dist)\/|\.(test|spec|stories|e2e)\.|(^|\/)apps\/web\/start\/(acceptance|browser)|routeTree\.gen\.ts$/
const SOURCE_FILE = /\.(ts|tsx|mts|js|mjs|cjs|html)$/
const URL_HOST = /\b(?:https?|wss?):\/\/([a-z0-9][a-z0-9.-]*\.[a-z]{2,})/gi
const RESERVED_HOST = /(^|\.)(example(\.com|\.org|\.net)?|invalid|localhost|test|local)$/

export type Finding = { file: string; line: number; message: string }

function trackedFiles(): string[] {
  const run = Bun.spawnSync(['git', 'ls-files', '-z'], { cwd: root })
  if (run.exitCode !== 0) throw new Error('git ls-files failed')
  return new TextDecoder().decode(run.stdout).split('\0').filter(Boolean)
}

const read = (file: string) => readFileSync(join(root, file), 'utf8')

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

async function workerConfigs(): Promise<WorkerConfig[]> {
  const cloudflare = (await import('../apps/web/cloudflare.config.ts')).default as (
    context: Record<string, unknown>
  ) => unknown
  const deployed = (await cloudflare({ isPreview: false, mode: 'production' })) as {
    worker?: unknown
  }
  const { createSimHostDeploymentConfig } = await import('./write-sim-host-wrangler-config.mjs')
  return [
    { file: 'apps/web/wrangler.jsonc', config: parseJsonc(read('apps/web/wrangler.jsonc')) },
    { file: 'apps/web/cloudflare.config.ts', config: deployed.worker },
    {
      file: 'scripts/write-sim-host-wrangler-config.mjs',
      // Placeholder inputs: only the observability block matters here.
      config: createSimHostDeploymentConfig({
        CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32),
        SIM_EXPORT_PREFIX: 'privacy-check',
      }),
    },
  ]
}

export async function main(): Promise<number> {
  const files = trackedFiles()
  const page = readPrivacyPage(read('docs/privacy.md'))
  const manifests = files
    .filter((file) => file === 'package.json' || /(^|\/)package\.json$/.test(file))
    .filter((file) => !/(^|\/)(fixtures|test-fixtures|node_modules)\//.test(file))
    .map((file) => ({ file, text: read(file) }))
  const sources = files
    .filter(
      (file) =>
        EXTRA_SOURCE.includes(file) ||
        (SOURCE_ROOTS.some((dir) => file.startsWith(`${dir}/`)) &&
          SOURCE_FILE.test(file) &&
          !NOT_SHIPPED.test(file))
    )
    .map((file) => ({ file, text: read(file) }))
  const findings = [
    ...checkDependencies(manifests),
    ...checkSource(sources, page),
    ...checkWorkerLogging(await workerConfigs()),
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
}

if (import.meta.main) process.exit(await main())
