import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createCcusageInstaller,
  type CcusageInstaller,
  type RunInstall,
} from '../shell/src/ccusage/install'
import {
  accountHomesEnv,
  createCcusageHost,
  parseBlocksReport,
  parseUnifiedReport,
  UsageHostError,
  type CcusageRun,
} from '../shell/src/dev-runtime/usage/ccusage'
import {
  catalogPrices,
  createOnlinePrices,
  normalizeModel,
  priceRow,
  type OnlinePrices,
} from '../shell/src/dev-runtime/usage/online-prices'
import { createUsageService } from '../shell/src/dev-runtime/usage/service'
import { decodeUsageAppState, decodeUsageReport } from '../../../packages/types/src/dev-runtime'

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'dev-runtime', 'usage', 'fixtures')
const sections = readFileSync(join(fixtures, 'ccusage-20.0.48-sections.json'), 'utf8')
const blocks = readFileSync(join(fixtures, 'ccusage-20.0.48-blocks.json'), 'utf8')

const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-usage-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fakeInstaller(
  state: {
    verified?: () => string | undefined
    install?: () => Promise<string>
  } = {}
): CcusageInstaller & { removed: number } {
  let installed = false
  const fake = {
    removed: 0,
    version: () => '20.0.48',
    verified: state.verified ?? (() => (installed ? '/data/tools/ccusage/bin' : undefined)),
    install:
      state.install ??
      (async () => {
        installed = true
        return '/data/tools/ccusage/bin'
      }),
    remove: () => {
      installed = false
      fake.removed += 1
    },
  }
  return fake
}

function host(
  options: {
    run?: CcusageRun
    installer?: CcusageInstaller
    now?: () => number
    scanDir?: string
    onlinePrices?: OnlinePrices
  } = {}
) {
  const calls: string[][] = []
  const run: CcusageRun =
    options.run ??
    (async (_binary, args) => {
      calls.push([...args])
      return {
        exitCode: 0,
        stdout: args[0] === 'blocks' ? blocks : sections,
        stderr: '',
      }
    })
  const created = createCcusageHost({
    installer: options.installer ?? fakeInstaller(),
    statePath: join(tempDir(), 'usage', 'ccusage.json'),
    run,
    now: options.now ?? (() => Date.parse('2026-11-10T08:00:00Z')),
    defaultTimezone: () => 'Europe/London',
    ...(options.scanDir ? { scanDir: options.scanDir } : {}),
    ...(options.onlinePrices ? { onlinePrices: options.onlinePrices } : {}),
  })
  return { ...created, calls }
}

describe('ccusage parsing (fixtures captured from 20.0.48)', () => {
  test('reads every unified section with per-agent and per-model rows', () => {
    const parsed = parseUnifiedReport(sections, ['daily', 'weekly', 'monthly', 'session'])
    expect(parsed.sections.daily?.length).toBe(2)
    const day = parsed.sections.daily![0]!
    expect(day.agents.map((agent) => agent.agent)).toContain('claude')
    expect(day.agents[0]!.models.length).toBeGreaterThan(0)
    expect(BigInt(day.totalTokens)).toBeGreaterThan(0n)
    // A session row is a single agent's session: it becomes its own agent row.
    const session = parsed.sections.session![0]!
    expect(session.agents).toHaveLength(1)
    expect(session.lastActivity).toBe('2026-11-10T06:22:52.879Z')
    expect(parsed.unpricedModels).toEqual(['mimo-v2.6-flash-free'])
  })

  test('refuses the legacy {type,data} shape and a drifted field instead of guessing', () => {
    expect(() => parseUnifiedReport('{"type":"daily","data":[]}', ['daily'])).toThrow(
      UsageHostError
    )
    const drifted = JSON.parse(sections)
    drifted.daily[0].agents[0].totalCost = 'free'
    expect(() => parseUnifiedReport(JSON.stringify(drifted), ['daily'])).toThrow(/totalCost/)
    expect(() => parseUnifiedReport('not json', ['daily'])).toThrow(/JSON/)
    const missing = JSON.parse(sections)
    delete missing.daily[0].agents
    expect(() => parseUnifiedReport(JSON.stringify(missing), ['daily'])).toThrow(/--by-agent/)
  })

  test('reads Claude 5-hour blocks, with burn rate and projection on the active one only', () => {
    const parsed = parseBlocksReport(blocks)
    const active = parsed.find((block) => block.active)
    expect(active?.projection?.remainingMinutes).toBeGreaterThan(0)
    expect(active?.burnRateCostMicrosPerHour).toBeDefined()
    for (const block of parsed.filter((candidate) => !candidate.active))
      expect(block.projection).toBeUndefined()
  })
})

describe('the Usage host', () => {
  test('reads nothing until Usage is turned on', async () => {
    const usage = host()
    expect(usage.status().enabled).toBe(false)
    await expect(usage.report({ granularity: 'daily' })).rejects.toMatchObject({
      code: 'capability_unavailable',
    })
    expect(await usage.adapter.fetchUsage({ now: Date.now })).toEqual({
      ok: true,
      observations: [],
    })
    expect(usage.calls).toHaveLength(0)
  })

  test('runs offline with argv only and one load for every section', async () => {
    const usage = host()
    await usage.setEnabled(true)
    const report = decodeUsageReport(
      await usage.report({
        granularity: 'daily',
        since: '2026-10-28',
        until: '2026-11-10',
      })
    )
    expect(report.basis).toBe('local_transcript_estimate')
    expect(report.offlinePrices).toBe(true)
    expect(report.engine).toEqual({ name: 'ccusage', version: '20.0.48' })
    // One scan per zone: the range is sliced on the host, never passed to ccusage (#252).
    expect(usage.calls[0]).toEqual([
      'daily',
      '--json',
      '--timezone',
      'Europe/London',
      '--offline',
      '--by-agent',
      '--sections',
      'daily,weekly,monthly,session',
    ])
    // Another granularity over the same range is served from the same scan.
    await usage.report({
      granularity: 'session',
      since: '2026-10-28',
      until: '2026-11-10',
    })
    expect(usage.calls).toHaveLength(1)
  })

  test('online prices price the models the bundled list lacks, without a rescan', async () => {
    const catalog = {
      acme: {
        models: { 'mimo-v2.6-flash-free': { cost: { input: 1, output: 2 } } },
      },
    }
    const usage = host({
      onlinePrices: { lookup: async () => catalogPrices(catalog) },
    })
    await usage.setEnabled(true)
    const offline = await usage.report({ granularity: 'daily' })
    expect(offline.unpricedModels).toEqual(['mimo-v2.6-flash-free'])
    const online = decodeUsageReport(
      await usage.report({ granularity: 'daily', onlinePrices: true })
    )
    expect(online.offlinePrices).toBe(false)
    expect(online.unpricedModels).toEqual([])
    expect(online.totals.costMicros).toBe(offline.totals.costMicros)
    // Still one offline scan: prices never cost a rescan.
    expect(usage.calls).toHaveLength(1)
    expect(usage.calls[0]).toContain('--offline')
  })

  test('a month with more models than a row may carry keeps the most used', async () => {
    const scan = JSON.parse(sections) as {
      daily: Array<{
        period: string
        agents: Array<{ modelBreakdowns: Array<Record<string, unknown>> }>
      }>
    }
    const [first, last] = [scan.daily[0]!, scan.daily.at(-1)!]
    const like = first.agents[0]!.modelBreakdowns[0]!
    // 40 models on each of two days of one month: 80 in the month.
    for (const [day, name] of [
      [first, 'early'],
      [last, 'late'],
    ] as const) {
      day.agents.splice(1)
      day.agents[0]!.modelBreakdowns = Array.from({ length: 40 }, (_, index) => ({
        ...like,
        modelName: `${name}-${index}`,
        totalTokens: name === 'late' ? 1_000 : 10,
      }))
    }
    const created = host({
      run: async () => ({ exitCode: 0, stdout: JSON.stringify(scan), stderr: '' }),
    })
    await created.setEnabled(true)
    const month = decodeUsageReport(
      await created.report({ granularity: 'monthly', since: first.period, until: last.period })
    )
    const models = month.rows[0]!.agents[0]!.models.map((model) => model.model)
    expect(models).toHaveLength(64)
    expect(models.filter((model) => model.startsWith('late-'))).toHaveLength(40)
  })

  test('a saved scan answers at once after a restart, and an old one refreshes behind it', async () => {
    const scanDir = join(tempDir(), 'scans')
    let clock = Date.parse('2026-11-10T08:00:00Z')
    const statePath = join(tempDir(), 'usage', 'ccusage.json')
    const calls: string[][] = []
    const make = () =>
      createCcusageHost({
        installer: fakeInstaller({ verified: () => '/bin/ccusage' }),
        statePath,
        scanDir,
        run: async (_binary, args) => {
          calls.push([...args])
          return { exitCode: 0, stdout: sections, stderr: '' }
        },
        now: () => clock,
        defaultTimezone: () => 'Europe/London',
      })
    const first = make()
    await first.setEnabled(true)
    const scanned = await first.report({ granularity: 'daily' })
    expect(calls).toHaveLength(1)
    // A new process: the saved scan answers without running ccusage.
    clock += 60_000
    const second = make()
    const saved = await second.report({ granularity: 'daily' })
    expect(calls).toHaveLength(1)
    expect(saved.generatedAt).toBe(scanned.generatedAt)
    // Past the cache window the old scan still answers at once while a new one runs.
    clock += 10 * 60_000
    const stale = await second.report({ granularity: 'daily' })
    expect(stale.generatedAt).toBe(scanned.generatedAt)
    // Reports asked while the background rescan runs keep answering from the old scan and join
    // the rescan instead of starting another; once it lands they answer from it.
    const rescanDeadline = Date.now() + 2_000
    let fresh = await second.report({ granularity: 'daily' })
    while (fresh.generatedAt === scanned.generatedAt) {
      if (Date.now() > rescanDeadline)
        throw new Error('timed out waiting for the background rescan')
      await Bun.sleep(1)
      fresh = await second.report({ granularity: 'daily' })
    }
    expect(calls).toHaveLength(2)
    // Turning Usage off deletes what was saved.
    await second.setEnabled(false)
    expect(existsSync(scanDir)).toBe(false)
  })

  test('an unpriced model is priced from its tokens and its agent and row add it up', () => {
    const counts = {
      inputTokens: '1000000',
      outputTokens: '500000',
      cacheCreationTokens: '0',
      cacheReadTokens: '2000000',
      totalTokens: '3500000',
    }
    const row = {
      period: '2026-11-10',
      ...counts,
      costMicros: '1000000',
      agents: [
        {
          agent: 'opencode',
          ...counts,
          costMicros: '1000000',
          models: [
            { model: 'priced', ...counts, costMicros: '1000000' },
            { model: 'kimi-k2.5', ...counts, costMicros: '0' },
          ],
        },
      ],
    }
    const lookup = catalogPrices({
      m: {
        models: {
          'kimi-k2.5': { cost: { input: 1, output: 4, cache_read: 0.1 } },
        },
      },
    })
    const { row: out, added } = priceRow(row, new Set(['kimi-k2.5']), lookup)
    // 1M × $1 + 0.5M × $4 + 2M × $0.10 = $3.20
    expect(added).toBe(3_200_000n)
    expect(out.costMicros).toBe('4200000')
    expect(out.agents[0]!.costMicros).toBe('4200000')
    expect(out.agents[0]!.models[1]!.costMicros).toBe('3200000')
  })

  test('a model is priced by its maker, not by whichever reseller the catalog lists first', () => {
    const at = (input: number, output: number) => ({
      models: { 'grok-4.7': { cost: { input, output } } },
    })
    const price = catalogPrices({ aigrow: at(0.5, 1.5), xai: at(2, 6), other: at(3, 9) })
    expect(price('grok-4.7')).toMatchObject({ input: 2, output: 6 })
    // A model that only resellers list still has a price.
    expect(catalogPrices({ aigrow: at(0.5, 1.5) })('grok-4.7')?.input).toBe(0.5)
  })

  test('the models.dev catalog is read once a day and normalizes model names', async () => {
    expect(normalizeModel('openrouter/moonshotai/Kimi-K2.5')).toBe('kimi-k2.5')
    expect(normalizeModel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5')
    // How ccusage 20.1.3 names a model that Pi ran.
    expect(normalizeModel('[pi] MiniMax-M4-Highspeed')).toBe('minimax-m4-highspeed')
    let downloads = 0
    const cachePath = join(tempDir(), 'models-dev.json')
    const prices = createOnlinePrices({
      cachePath,
      fetch: async () => {
        downloads += 1
        return JSON.stringify({
          p: {
            models: { 'mimo-v2-flash': { cost: { input: 0.1, output: 0.3 } } },
          },
        })
      },
    })
    expect((await prices.lookup())?.('xiaomi/mimo-v2-flash')?.output).toBe(0.3)
    await prices.lookup()
    expect(downloads).toBe(1)
    // Saved: a new process reads the file instead of downloading.
    const again = createOnlinePrices({
      cachePath,
      fetch: async () => {
        throw new Error('offline')
      },
    })
    expect((await again.lookup())?.('mimo-v2-flash')?.input).toBe(0.1)
  })

  // Each period and range asked again and waited out the 15-second limit while models.dev hung.
  test('a price list that fails is not asked for again at once', async () => {
    let clock = Date.parse('2026-11-10T08:00:00Z')
    let downloads = 0
    let fail = () => {}
    const prices = createOnlinePrices({
      cachePath: join(tempDir(), 'models-dev.json'),
      now: () => clock,
      fetch: () => {
        downloads += 1
        return new Promise((_resolve, reject) => {
          fail = () => reject(new Error('timed out'))
        })
      },
    })
    const waiting = [prices.lookup(), prices.lookup()]
    fail()
    expect(await Promise.all(waiting)).toEqual([undefined, undefined])
    expect(await prices.lookup()).toBeUndefined()
    expect(downloads).toBe(1)
    clock += 60_000
    void prices.lookup()
    expect(downloads).toBe(2)
    fail()
  })

  // The first provider listed won, so Gemini was priced at a reseller's half rate.
  test("a model's own maker sets its price, whatever order the catalog lists them in", () => {
    const at = (input: number, maker?: string) => ({
      models: {
        'gemini-3.6-flash': {
          cost: { input, output: input * 5 },
          ...(maker ? { canonical_model_id: `${maker}/gemini-3.6-flash` } : {}),
        },
      },
    })
    const reseller = at(0.75, 'google')
    expect(catalogPrices({ reseller, google: at(1.5, 'google') })('gemini-3.6-flash')?.input).toBe(
      1.5
    )
    expect(catalogPrices({ google: at(1.5, 'google'), reseller })('gemini-3.6-flash')?.input).toBe(
      1.5
    )
    // The catalog names no maker: a known one's own price still wins, then the first listed.
    expect(catalogPrices({ reseller: at(0.75), google: at(1.5) })('gemini-3.6-flash')?.input).toBe(
      1.5
    )
    expect(catalogPrices({ reseller: at(0.75), other: at(1.5) })('gemini-3.6-flash')?.input).toBe(
      0.75
    )
  })

  test('names only the unpriced models the report itself used', async () => {
    const usage = host()
    await usage.setEnabled(true)
    const models = async (request: { since?: string; until?: string; agents?: string[] }) =>
      (await usage.report({ granularity: 'daily', ...request })).unpricedModels
    expect(await models({ since: '2026-11-01', until: '2026-11-10' })).toEqual([
      'mimo-v2.6-flash-free',
    ])
    // Last used on 9 November: not a gap in a later range, nor in another agent's cost.
    expect(await models({ since: '2026-11-10', until: '2026-11-10' })).toEqual([])
    expect(await models({ agents: ['codex'] })).toEqual([])
  })

  test('filters to the chosen agents and re-totals', async () => {
    const usage = host()
    await usage.setEnabled(true)
    const report = await usage.report({
      granularity: 'daily',
      agents: ['codex'],
    })
    expect(report.agents).toEqual(['codex'])
    for (const row of report.rows)
      expect(row.agents.every((agent) => agent.agent === 'codex')).toBe(true)
    const summed = report.rows.reduce((total, row) => total + BigInt(row.totalTokens), 0n)
    expect(report.totals.totalTokens).toBe(summed.toString())
  })

  test('turning Usage off clears saved results', async () => {
    const usage = host()
    await usage.setEnabled(true)
    await usage.report({ granularity: 'daily' })
    await usage.setEnabled(false)
    await usage.setEnabled(true)
    await usage.report({ granularity: 'daily' })
    expect(usage.calls).toHaveLength(2)
  })

  test('turning on installs first; a failed install leaves Usage off', async () => {
    const usage = host({
      installer: fakeInstaller({
        install: async () => {
          const { CcusageInstallError } = await import('../shell/src/ccusage/install')
          throw new CcusageInstallError('ccusage_digest_mismatch', 'tampered')
        },
      }),
    })
    await expect(usage.setEnabled(true)).rejects.toMatchObject({
      code: 'capability_unavailable',
    })
    expect(usage.status().enabled).toBe(false)
    expect(usage.calls).toHaveLength(0)
  })

  test('a binary changed after install is reported, never run', async () => {
    const installer = fakeInstaller()
    const usage = host({ installer })
    await usage.setEnabled(true)
    installer.verified = () => {
      throw new Error('changed')
    }
    expect(decodeUsageAppState(usage.status()).engine.state).toBe('digest_mismatch')
  })

  test('turning off deletes the install', async () => {
    const installer = fakeInstaller()
    const usage = host({ installer })
    await usage.setEnabled(true)
    await usage.setEnabled(false)
    expect(installer.removed).toBe(1)
    expect(usage.status().engine.state).toBe('missing')
  })

  // An app update makes the next report reinstall; turning off mid-way left that download behind.
  test('turning off during a reinstall deletes what it downloaded', async () => {
    let finish = () => {}
    let installed = true
    const installer = fakeInstaller({
      verified: () => (installed ? '/bin/ccusage' : undefined),
      install: () =>
        new Promise((resolve) => {
          finish = () => {
            installed = true
            resolve('/bin/ccusage')
          }
        }),
    })
    installer.remove = () => {
      installed = false
    }
    const usage = host({ installer })
    await usage.setEnabled(true)
    installed = false
    const report = usage.report({ granularity: 'daily' }).catch((error: unknown) => error)
    await usage.setEnabled(false)
    finish()
    expect(await report).toBeInstanceOf(UsageHostError)
    expect(installed).toBe(false)
    expect(usage.calls).toHaveLength(0)
  })

  // Windows keeps a running binary locked, so deleting it threw before the choice was saved: Usage
  // stayed on and went on reading transcripts.
  test('turning off holds when the download cannot be deleted', async () => {
    const installer = fakeInstaller()
    const usage = host({ installer })
    await usage.setEnabled(true)
    installer.remove = () => {
      throw new Error('EBUSY: resource busy or locked')
    }
    expect((await usage.setEnabled(false)).enabled).toBe(false)
    expect(usage.status().enabled).toBe(false)
    await expect(usage.report({ granularity: 'daily' })).rejects.toThrow(/Usage is off/)
  })

  test('a failing run is reported with its exit code and is not cached', async () => {
    let attempts = 0
    const usage = host({
      run: async () => {
        attempts += 1
        return { exitCode: 2, stdout: '', stderr: 'Unknown option' }
      },
    })
    await usage.setEnabled(true)
    await expect(usage.report({ granularity: 'daily' })).rejects.toThrow(/exited with 2/)
    await expect(usage.report({ granularity: 'daily' })).rejects.toThrow(/exited with 2/)
    expect(attempts).toBe(2)
  })

  test('the resources adapter reports per-agent 30-day estimates', async () => {
    const usage = host()
    await usage.setEnabled(true)
    const result = await usage.adapter.fetchUsage({ now: Date.now })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.observations.map((row) => row.provider).toSorted()).toEqual([
      'ccusage:claude',
      'ccusage:codex',
      'ccusage:opencode',
    ])
    for (const row of result.observations) {
      expect(row.confidence).toBe('estimated')
      expect(row.unit).toBe('tokens')
      expect(row.accountLabel).toBe('Last 30 days')
    }
    expect(usage.adapter.source).toBe('local_transcript_estimate')
  })

  // The first listing after a restart answered from an old saved scan but was stamped as just
  // captured, so it stayed for five minutes with nothing marking it as old.
  test("an estimate from an old saved scan keeps that scan's time and has expired", async () => {
    const scanned = Date.parse('2026-11-10T08:00:00Z')
    let clock = scanned
    const usage = host({ now: () => clock })
    await usage.setEnabled(true)
    await usage.report({ granularity: 'daily' })
    clock += 60 * 60_000
    const service = createUsageService({ adapters: [usage.adapter], now: () => clock })
    await service.refreshStale()
    const [record] = service.list()
    expect(record!.capturedAt).toBe(new Date(scanned).toISOString())
    expect(Date.parse(record!.expiresAt!)).toBe(scanned + 5 * 60_000)
    expect(service.fresh()).toBe(false)
  })

  test('blocks reports carry the windows and decode on the wire', async () => {
    const usage = host()
    await usage.setEnabled(true)
    const report = decodeUsageReport(await usage.report({ granularity: 'blocks' }))
    expect(report.blocks?.length).toBe(2)
    expect(usage.calls[0]?.[0]).toBe('blocks')
  })

  test('rejects malformed ranges and zones before running anything', async () => {
    const usage = host()
    await usage.setEnabled(true)
    await expect(usage.report({ granularity: 'daily', since: '20261101' })).rejects.toThrow(
      /YYYY-MM-DD/
    )
    await expect(usage.report({ granularity: 'daily', timezone: '$(rm -rf)' })).rejects.toThrow(
      /IANA/
    )
    expect(usage.calls).toHaveLength(0)
  })
})

describe('installing the pinned ccusage', () => {
  const shippedDir = join(import.meta.dir, '..', 'shell', 'resources', 'ccusage')
  const binaryRel = join('node_modules', '@ccusage', 'ccusage-linux-x64', 'bin', 'ccusage')

  function installer(run: RunInstall) {
    const root = join(tempDir(), 'tools', 'ccusage')
    return {
      root,
      installer: createCcusageInstaller({
        shippedDir,
        root,
        bun: '/app/bun',
        run,
        platform: 'linux',
        arch: 'x64',
      }),
    }
  }

  test('the shipped lockfile pins ccusage and all six platform packages', () => {
    const manifest = JSON.parse(readFileSync(join(shippedDir, 'package.json'), 'utf8'))
    expect(manifest.dependencies.ccusage).toMatch(/^\d+\.\d+\.\d+$/)
    const lock = readFileSync(join(shippedDir, 'bun.lock'), 'utf8')
    for (const target of [
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ])
      expect(lock).toMatch(
        new RegExp(
          `@ccusage/ccusage-${target}@${manifest.dependencies.ccusage}", "", \\{[^}]*\\}, "sha512-`
        )
      )
  })

  test("runs a frozen, script-free install isolated from the user's Bun setup", async () => {
    let seen: { args: readonly string[]; cwd: string; env: Record<string, string> } | undefined
    const { root, installer: ccusage } = installer(async (_bun, args, options) => {
      seen = { args, ...options }
      const binary = join(options.cwd, binaryRel)
      mkdirSync(join(binary, '..'), { recursive: true })
      writeFileSync(binary, 'native')
      return { exitCode: 0, output: '' }
    })
    expect(await ccusage.install()).toBe(join(root, binaryRel))
    expect(seen?.args).toEqual([
      'install',
      '--frozen-lockfile',
      '--production',
      '--ignore-scripts',
      '--no-progress',
    ])
    expect(seen?.env.BUN_INSTALL_CACHE_DIR).toBe(join(root, '.cache'))
    expect(seen?.env.HOME).toBe(join(root, '.home'))
    expect(readFileSync(join(root, 'bunfig.toml'), 'utf8')).toContain('linker = "hoisted"')
    expect(readFileSync(join(root, 'bun.lock'))).toEqual(readFileSync(join(shippedDir, 'bun.lock')))
    expect(ccusage.verified()).toBe(join(root, binaryRel))
  })

  test('a checksum failure in the install fails closed and leaves nothing behind', async () => {
    const { root, installer: ccusage } = installer(async () => ({
      exitCode: 1,
      output: 'error: Integrity check failed for tarball: @ccusage/ccusage-linux-x64',
    }))
    await expect(ccusage.install()).rejects.toMatchObject({
      code: 'ccusage_digest_mismatch',
    })
    expect(existsSync(root)).toBe(false)
    expect(ccusage.verified()).toBeUndefined()
  })

  test('a binary changed after install is refused', async () => {
    const { root, installer: ccusage } = installer(async (_bun, _args, options) => {
      const binary = join(options.cwd, binaryRel)
      mkdirSync(join(binary, '..'), { recursive: true })
      writeFileSync(binary, 'native')
      return { exitCode: 0, output: '' }
    })
    await ccusage.install()
    writeFileSync(join(root, binaryRel), 'tampered')
    expect(() => ccusage.verified()).toThrow(/changed after ADEA verified it/)
    ccusage.remove()
    expect(existsSync(root)).toBe(false)
  })
})

describe('other provider accounts', () => {
  test('are read beside the default folders, and an account that never ran is left out', () => {
    const root = tempDir()
    const claude = join(root, 'claude')
    mkdirSync(join(claude, 'projects'), { recursive: true })
    const accounts = [
      { family: 'claude-code' as const, home: claude },
      { family: 'claude-code' as const, home: join(root, 'never-ran') },
      { family: 'codex' as const, home: join(root, 'codex') },
      { family: 'gemini' as const, home: join(root, 'gemini') },
    ]
    const home = join(root, 'home')
    expect(accountHomesEnv(accounts, {}, home)).toEqual({
      CLAUDE_CONFIG_DIR: [join(home, '.config', 'claude'), join(home, '.claude'), claude].join(','),
      CODEX_HOME: [join(home, '.codex'), join(root, 'codex')].join(','),
      GEMINI_DATA_DIR: [join(home, '.gemini'), join(root, 'gemini', '.gemini')].join(','),
    })
    // The person's own setting stays, instead of the defaults.
    expect(accountHomesEnv(accounts.slice(0, 1), { CLAUDE_CONFIG_DIR: '/own' }, home)).toEqual({
      CLAUDE_CONFIG_DIR: `/own,${claude}`,
    })
    expect(accountHomesEnv([], {}, home)).toEqual({})
  })

  test('reach the scan, and the consent sheet names them', async () => {
    const codex = join(tempDir(), 'codex')
    const seen: (string | undefined)[] = []
    const created = createCcusageHost({
      installer: fakeInstaller(),
      statePath: join(tempDir(), 'usage', 'ccusage.json'),
      run: async (_binary, _args, _signal, env) => {
        seen.push(env?.CODEX_HOME)
        return { exitCode: 0, stdout: sections, stderr: '' }
      },
      accountHomes: () => [
        { family: 'codex', home: codex },
        { family: 'codex', home: join(codex, 'second') },
      ],
    })
    expect(created.status().sources.at(-1)).toBe('Your other Codex accounts')
    await created.setEnabled(true)
    await created.report({ granularity: 'daily' })
    expect(seen[0]).toContain(codex)
  })
})
