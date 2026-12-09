// The privacy guard (scripts/checks/check-privacy.ts, docs/privacy.md): what it reads from the page, and
// each kind of change it refuses.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  checkDependencies,
  checkSource,
  checkWorkerLogging,
  main,
  parseJsonc,
  readPrivacyPage,
} from './check-privacy'

const PAGE = `# Privacy

## Hosts Adea contacts

| Host | Kind | When |
| ---- | ---- | ---- |
| \`adea.dev\` | fetch | Updates. |
| \`gitlab.com\` | fetch | Plugins. |

## Other tools' files Adea reads

| What | Where in the code | When |
| ---- | ----------------- | ---- |
| Sign-ins | \`apps/desktop/shell/src/usage-limits.ts\` | After Connect |

## The guard

Mentions \`not-a-host.dev\` and \`scripts/checks/check-privacy.ts\` outside the tables.
`

const page = readPrivacyPage(PAGE)
const source = (file: string, text: string) => checkSource([{ file, text }], page)

describe('reading docs/privacy.md', () => {
  test('takes hosts and reader files only from their own tables', () => {
    expect([...page.hosts]).toEqual(['adea.dev', 'gitlab.com'])
    expect([...page.readers]).toEqual(['apps/desktop/shell/src/usage-limits.ts'])
  })

  test('the real page lists the hosts the app is known to need', () => {
    const real = readPrivacyPage(
      readFileSync(join(import.meta.dir, '../..', 'docs/privacy.md'), 'utf8')
    )
    for (const host of ['octy.ink', 'adea.dev', 'registry.npmjs.org', 'models.dev'])
      expect(real.hosts.has(host)).toBe(true)
    expect(real.hosts.has('www.google.com')).toBe(false)
    expect(real.readers.has('apps/desktop/shell/src/usage-limits.ts')).toBe(true)
  })
})

describe('dependencies', () => {
  test.each([
    'posthog-js',
    '@sentry/node',
    'mixpanel-browser',
    '@amplitude/analytics-browser',
    'dd-trace',
    '@opentelemetry/sdk-node',
    '@opentelemetry/exporter-trace-otlp-http',
    '@vercel/analytics',
    'logrocket',
  ])('refuses %s in any dependency field', (name) => {
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
    ]) {
      const text = JSON.stringify({ [field]: { [name]: '1.0.0' } }, null, 2)
      const [finding] = checkDependencies([{ file: 'packages/x/package.json', text }])
      expect(finding).toMatchObject({ file: 'packages/x/package.json', line: 3 })
      expect(finding!.message).toContain(name)
    }
  })

  test.each(['@opentelemetry/api', 'effect', 'solid-js', 'segmented-control', 'zod'])(
    'allows %s',
    (name) => {
      const text = JSON.stringify({ dependencies: { [name]: '1.0.0' } })
      expect(checkDependencies([{ file: 'package.json', text }])).toEqual([])
    }
  )

  test('skips a manifest that is not JSON', () => {
    expect(checkDependencies([{ file: 'package.json', text: '{' }])).toEqual([])
  })
})

describe('shipped source', () => {
  test.each([
    ["navigator.sendBeacon('/x', body)", 'sendBeacon'],
    ["fetch('/api/telemetry/scene')", 'telemetry route'],
    ['`https://www.google.com/s2/favicons?domain=${d}`', 'favicon service'],
    ["'https://cdn.simpleicons.org/' + slug", 'icon service'],
    ['<script src="https://static.cloudflareinsights.com/beacon.min.js">', 'Cloudflare'],
    ['crashReporter.start({ uploadToServer: true })', 'crash reports'],
    ["posthog.capture('opened')", 'analytics'],
    ['Sentry.init({ dsn })', 'crash SDK'],
  ])('refuses %s', (line, why) => {
    const findings = source('apps/web/src/a.ts', `const ok = 1\n${line}\n`)
    expect(findings.length).toBeGreaterThan(0)
    expect(findings[0]!.line).toBe(2)
    expect(findings.map((finding) => finding.message).join(' ')).toMatch(new RegExp(why, 'i'))
  })

  test('a host the page does not list is refused, with its name', () => {
    expect(source('packages/a/src/b.ts', "fetch('https://api.tracker.io/v1')")).toEqual([
      {
        file: 'packages/a/src/b.ts',
        line: 1,
        message: 'api.tracker.io is not listed in docs/privacy.md',
      },
    ])
  })

  test('listed and reserved hosts pass, and a URL in a comment is not a request', () => {
    const text = [
      "fetch('https://adea.dev/releases')",
      "new WebSocket('wss://gitlab.com/x')",
      "fetch('https://api.example.com/x')",
      "fetch('http://app.localhost:3000/')",
      "fetch('https://relay.test/')",
      '// see https://elsewhere.io/docs',
      ' * https://elsewhere.io/docs',
    ].join('\n')
    expect(source('packages/a/src/b.ts', text)).toEqual([])
  })

  test('a host is matched without case or a trailing dot', () => {
    expect(source('packages/a/src/b.ts', "fetch('https://ADEA.dev./x')")).toEqual([])
  })

  test("reading another tool's sign-in is refused outside a listed file", () => {
    const line = "readFileSync(join(home, '.claude', '.credentials.json'))"
    expect(source('apps/desktop/shell/src/other.ts', line)).toEqual([
      {
        file: 'apps/desktop/shell/src/other.ts',
        line: 1,
        message: "reads another tool's sign-in; list this file in docs/privacy.md",
      },
    ])
    expect(source('apps/desktop/shell/src/usage-limits.ts', line)).toEqual([])
  })

  test.each([
    "'.codex', 'auth.json'",
    "spawn('security', ['find-generic-password', '-s', 'x'])",
    "'Claude Code-credentials'",
    "'state.vscdb'",
    "['auth', 'token']",
    "['gh', 'auth', '--show-token']",
    "'.aws/credentials'",
    "'.docker/config.json'",
    "'.config/gh/hosts.yml'",
    "'.netrc'",
  ])('recognises %s as a sign-in read', (line) => {
    expect(source('apps/desktop/shell/src/other.ts', line)).toHaveLength(1)
  })
})

const check = (config: unknown) =>
  checkWorkerLogging([{ file: 'apps/web/wrangler.jsonc', config }]).map((f) => f.message)

describe('Worker request logs', () => {
  const quiet = {
    observability: {
      enabled: true,
      head_sampling_rate: 1,
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false },
      traces: { enabled: false },
    },
  }
  const camel = {
    observability: {
      enabled: true,
      headSamplingRate: 1,
      redactQueryString: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: false },
    },
  }

  test('console diagnostics only passes, in both spellings, and so does no observability at all', () => {
    expect(check(quiet)).toEqual([])
    expect(check(camel)).toEqual([])
    expect(check({ observability: { enabled: false } })).toEqual([])
  })

  test('invocation logs, traces or full query strings coming back fail', () => {
    // The default Cloudflare setting: an invocation log and trace for every request.
    expect(check({ observability: { enabled: true, head_sampling_rate: 1 } })).toEqual([
      'invocation logs must be off (logs.invocation_logs: false)',
      'traces must be off (traces.enabled: false)',
      'query strings must be redacted (redact_query_string: true)',
    ])
    expect(check({ observability: { ...quiet.observability, logs: { enabled: true } } })).toEqual([
      'invocation logs must be off (logs.invocation_logs: false)',
    ])
    expect(check({ observability: { ...camel.observability, traces: { enabled: true } } })).toEqual(
      ['traces must be off (traces.enabled: false)']
    )
    expect(
      check({ observability: { ...quiet.observability, redact_query_string: false } })
    ).toEqual(['query strings must be redacted (redact_query_string: true)'])
    expect(check({})).toEqual([
      'observability is unset, so Cloudflare keeps invocation logs; turn them off',
    ])
  })

  test('exporting request logs anywhere fails', () => {
    expect(check({ ...quiet, logpush: true })).toEqual(['Logpush exports request logs'])
    expect(check({ ...quiet, tail_consumers: [{ service: 'collector' }] })).toEqual([
      'tail_consumers sends every request to another Worker',
    ])
    expect(check({ ...camel, tailConsumers: [{ worker: 'collector' }] })).toEqual([
      'tailConsumers sends every request to another Worker',
    ])
    expect(
      check({
        observability: {
          ...quiet.observability,
          logs: { enabled: true, invocation_logs: false, destinations: ['sink'] },
          traces: { enabled: false, destinations: ['sink'] },
        },
      })
    ).toEqual(['logs.destinations exports request logs', 'traces.destinations exports traces'])
  })

  test('the deploy configs read as wrangler reads them', () => {
    expect(
      parseJsonc(
        '{\n  // a comment with "quotes"\n  "url": "https://a.b//c", /* block */\n  "n": [1, 2,],\n}'
      )
    ).toEqual({ url: 'https://a.b//c', n: [1, 2] })
    const wrangler = parseJsonc(
      readFileSync(join(import.meta.dir, '../..', 'apps/web/wrangler.jsonc'), 'utf8')
    )
    expect(checkWorkerLogging([{ file: 'apps/web/wrangler.jsonc', config: wrangler }])).toEqual([])
  })
})

test('the repository passes the guard through its real file set', async () => {
  const log = console.log
  const error = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    expect(await main()).toBe(0)
  } finally {
    console.log = log
    console.error = error
  }
})
