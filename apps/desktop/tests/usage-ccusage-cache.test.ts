// The Usage host's scan cache: a running scan is joined (a refresh too), results expire and are
// evicted, "Updated" is the scan's finish time, unknown zones are refused before a scan, and
// turning Usage on keeps a verified install.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { CcusageInstaller } from '../shell/src/ccusage/install'
import { createCcusageHost, type CcusageRun } from '../shell/src/dev-runtime/usage/ccusage'

/** The host's cache lifetime (ccusage.ts). */
const CCUSAGE_CACHE_MS = 5 * 60_000

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'dev-runtime', 'usage', 'fixtures')
const sections = readFileSync(join(fixtures, 'ccusage-20.0.48-sections.json'), 'utf8')

const scratch: string[] = []

/** Polls `done` every 5 ms and fails, naming `what`, if it is still false after `timeoutMs`. */
async function until(done: () => boolean, what: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup(options: { verified?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-usage-cache-'))
  scratch.push(dir)
  let clock = Date.parse('2026-11-10T08:00:00Z')
  let installs = 0
  const installer: CcusageInstaller = {
    version: () => '20.0.48',
    verified: () => (options.verified ? '/bin/ccusage' : undefined),
    install: async () => {
      installs += 1
      return '/bin/ccusage'
    },
    remove: () => {},
  }
  const pending: Array<() => void> = []
  let scans = 0
  const run: CcusageRun = (_binary, _args) => {
    scans += 1
    return new Promise((resolve) => {
      pending.push(() => resolve({ exitCode: 0, stdout: sections, stderr: '' }))
    })
  }
  const host = createCcusageHost({
    installer,
    statePath: join(dir, 'usage', 'ccusage.json'),
    run,
    now: () => clock,
    defaultTimezone: () => 'Europe/London',
  })
  return {
    host,
    scans: () => scans,
    installs: () => installs,
    finishScans: () => {
      for (const resolve of pending.splice(0)) resolve()
    },
    advance: (ms: number) => {
      clock += ms
    },
    at: () => clock,
  }
}

describe('Usage scan cache', () => {
  test('a refresh during a running scan joins it instead of starting another', async () => {
    const t = setup({ verified: true })
    await t.host.setEnabled(true)
    const first = t.host.report({ granularity: 'daily' })
    await Promise.resolve()
    t.advance(30_000) // well past the old 5-second join window
    const refresh = t.host.report({ granularity: 'weekly', refresh: true })
    await Promise.resolve()
    expect(t.scans()).toBe(1)
    t.finishScans()
    await Promise.all([first, refresh])
  })

  test('"Updated" is when the scan finished, and the TTL counts from then', async () => {
    const t = setup({ verified: true })
    await t.host.setEnabled(true)
    const started = t.host.report({ granularity: 'daily' })
    await until(() => t.scans() === 1, 'the scan to start')
    t.advance(60_000) // a minute-long scan
    const finished = t.at()
    t.finishScans()
    const report = await started
    expect(Date.parse(report.generatedAt)).toBe(finished)

    t.advance(CCUSAGE_CACHE_MS - 1_000)
    const cachedReport = await t.host.report({ granularity: 'daily' })
    expect(t.scans()).toBe(1)
    expect(cachedReport.generatedAt).toBe(report.generatedAt)

    t.advance(2_000)
    const again = t.host.report({ granularity: 'daily' })
    await until(() => t.scans() === 2, 'the expired cache to rescan')
    t.finishScans()
    await again
  })

  test('an unknown zone is refused before any scan', async () => {
    const t = setup({ verified: true })
    await t.host.setEnabled(true)
    await expect(
      t.host.report({ granularity: 'daily', timezone: 'Bogus/Zone' })
    ).rejects.toMatchObject({ code: 'invalid_state' })
    expect(t.scans()).toBe(0)
  })

  test('turning Usage on keeps a verified install', async () => {
    const kept = setup({ verified: true })
    await kept.host.setEnabled(true)
    expect(kept.installs()).toBe(0)
    const fresh = setup({ verified: false })
    await fresh.host.setEnabled(true)
    expect(fresh.installs()).toBe(1)
  })
})

/** A host whose scans answer at once with the fixture, counting spawns. */
function instant() {
  const dir = mkdtempSync(join(tmpdir(), 'adea-usage-slice-'))
  scratch.push(dir)
  const calls: string[][] = []
  const host = createCcusageHost({
    installer: {
      version: () => '20.0.48',
      verified: () => '/bin/ccusage',
      install: async () => '/bin/ccusage',
      remove: () => {},
    },
    statePath: join(dir, 'usage', 'ccusage.json'),
    run: async (_binary, args) => {
      calls.push([...args])
      return { exitCode: 0, stdout: sections, stderr: '' }
    },
    now: () => Date.parse('2026-11-10T08:00:00Z'),
    defaultTimezone: () => 'Europe/London',
  })
  return { host, calls }
}

describe('one scan per zone, sliced per request (#252)', () => {
  test('switching period and range never starts a second scan', async () => {
    const { host, calls } = instant()
    await host.setEnabled(true)
    await host.report({ granularity: 'daily', since: '2026-10-28', until: '2026-11-10' })
    await host.report({ granularity: 'weekly', since: '2026-11-03', until: '2026-11-10' })
    await host.report({ granularity: 'session', since: '2026-11-10', until: '2026-11-10' })
    await host.report({ granularity: 'monthly' })
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toContain('--since')
    // Another zone is another scan.
    await host.report({ granularity: 'daily', timezone: 'America/New_York' })
    expect(calls).toHaveLength(2)
  })

  test('days and sessions are filtered; weeks and months are rebuilt from the kept days', async () => {
    const { host } = instant()
    await host.setEnabled(true)
    const range = { since: '2026-11-09', until: '2026-11-10' } as const
    const daily = await host.report({ granularity: 'daily', ...range })
    expect(daily.rows.map((row) => row.period)).toEqual(['2026-11-09'])
    expect(daily.totals.totalTokens).toBe('261666619')
    // 2026-11-09 is a Monday: its own week, and only its tokens count in November.
    const weekly = await host.report({ granularity: 'weekly', ...range })
    expect(weekly.rows.map((row) => [row.period, row.totalTokens])).toEqual([
      ['2026-11-09', '261666619'],
    ])
    const monthly = await host.report({ granularity: 'monthly', ...range })
    expect(monthly.rows.map((row) => [row.period, row.totalTokens])).toEqual([
      ['2026-11', '261666619'],
    ])
    // Per-agent rows survive the merge, with their models.
    expect(weekly.rows[0]!.agents.map((agent) => agent.agent).toSorted()).toEqual(
      daily.rows[0]!.agents.map((agent) => agent.agent).toSorted()
    )
    expect(weekly.rows[0]!.agents[0]!.models.length).toBeGreaterThan(0)
    // Sunday 2026-11-08 belongs to the week of Monday 2026-11-02.
    const sunday = await host.report({
      granularity: 'weekly',
      since: '2026-11-08',
      until: '2026-11-08',
    })
    expect(sunday.rows.map((row) => row.period)).toEqual(['2026-11-02'])
    // Sessions are kept by their last activity's day in the report's zone.
    const sessions = await host.report({ granularity: 'session', ...range })
    expect(sessions.rows).toHaveLength(3)
    const none = await host.report({ granularity: 'session', since: '2026-11-11' })
    expect(none.rows).toEqual([])
    // No range: ccusage's own sections and totals, unchanged.
    const all = await host.report({ granularity: 'weekly' })
    expect(all.rows.map((row) => row.period)).toEqual(['2026-11-02'])
  })

  test('turning Usage off aborts a running scan and drops its result', async () => {
    const signals: AbortSignal[] = []
    const dir = mkdtempSync(join(tmpdir(), 'adea-usage-abort-'))
    scratch.push(dir)
    const host = createCcusageHost({
      installer: {
        version: () => '20.0.48',
        verified: () => '/bin/ccusage',
        install: async () => '/bin/ccusage',
        remove: () => {},
      },
      statePath: join(dir, 'usage', 'ccusage.json'),
      run: (_binary, _args, signal) =>
        new Promise((_resolve, reject) => {
          signals.push(signal!)
          signal!.addEventListener('abort', () => reject(new Error('killed')))
        }),
      defaultTimezone: () => 'Europe/London',
    })
    await host.setEnabled(true)
    const running = host.report({ granularity: 'daily' })
    await until(() => signals.length === 1, 'the scan to start')
    await host.setEnabled(false)
    expect(signals[0]!.aborted).toBe(true)
    await expect(running).rejects.toMatchObject({ message: 'Usage was turned off' })
  })

  test('the real spawn kills the ccusage child when Usage is turned off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-usage-kill-'))
    scratch.push(dir)
    const pidFile = join(dir, 'pid')
    const binary = join(dir, 'ccusage')
    // Stands in for a minute-long scan. `exec` makes the recorded pid the sleeping scan itself.
    writeFileSync(binary, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`)
    chmodSync(binary, 0o755)
    const host = createCcusageHost({
      installer: {
        version: () => '20.0.48',
        verified: () => binary,
        install: async () => binary,
        remove: () => {},
      },
      statePath: join(dir, 'usage', 'ccusage.json'),
      defaultTimezone: () => 'Europe/London',
    })
    await host.setEnabled(true)
    const started = Date.now()
    const running = host.report({ granularity: 'daily' })
    await until(
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf8').endsWith('\n'),
      'the scan to start'
    )
    const pid = Number(readFileSync(pidFile, 'utf8'))
    expect(alive(pid)).toBe(true)
    await host.setEnabled(false)
    await expect(running).rejects.toMatchObject({ message: 'Usage was turned off' })
    expect(Date.now() - started).toBeLessThan(3_000)
    await until(() => !alive(pid), 'the ccusage child to be killed')
  })
})

describe('turning Usage off wins over an earlier turn-on', () => {
  test('an enable still installing does not undo a later disable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-usage-intent-'))
    scratch.push(dir)
    let finishInstall: () => void = () => {}
    let installed = false
    const changes: boolean[] = []
    const host = createCcusageHost({
      installer: {
        version: () => '20.0.48',
        verified: () => (installed ? '/bin/ccusage' : undefined),
        install: () =>
          new Promise((resolve) => {
            finishInstall = () => {
              installed = true
              resolve('/bin/ccusage')
            }
          }),
        remove: () => {
          installed = false
        },
      },
      statePath: join(dir, 'usage', 'ccusage.json'),
      run: async () => ({ exitCode: 0, stdout: sections, stderr: '' }),
      defaultTimezone: () => 'Europe/London',
      onEnabledChange: (enabled) => changes.push(enabled),
    })
    const enabling = host.setEnabled(true)
    expect((await host.setEnabled(false)).enabled).toBe(false)
    finishInstall()
    expect((await enabling).enabled).toBe(false)
    expect(host.status().enabled).toBe(false)
    // The late install's files are removed again, and only the disable was announced.
    expect(installed).toBe(false)
    expect(changes).toEqual([false])
  })
})
