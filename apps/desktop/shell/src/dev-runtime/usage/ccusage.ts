// The Usage app's host: runs the bundled ccusage (shell/src/ccusage) against the coding agents'
// local transcripts and turns its JSON into the `dev.usage.*` wire DTOs.
//
// Privacy and opt-in: nothing here reads a transcript until the user turns Usage on (the App
// Library's consent sheet calls `dev.usage.setEnabled`), the choice is stored under the data dir,
// and turning it off clears every cached result, on disk too. ccusage always runs with
// `--offline`; online prices (opt-in) download the public models.dev catalog once a day and price
// the models ccusage's bundled list lacks (./online-prices.ts), so turning them on never rescans.
//
// Cost: a full scan of a busy machine takes tens of seconds (measured: about 37 s for 14 days
// across seven agents), so one run loads every unified section at once (`--sections`), concurrent
// requests share one run, and the run is bounded (timeout and output cap). The last scan is saved
// under the data dir and answered at once, even after a restart; a scan older than the cache
// window is answered too while a fresh one runs behind it (stale-while-revalidate). Parsing is strict against the pinned version's unified JSON shape: a drifted shape is a
// typed `invalid_state`, never a partial report.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import {
  USAGE_REPORT_MAX_ROWS,
  type UsageAgentRow,
  type UsageAppState,
  type UsageBinaryState,
  type UsageBlock,
  type UsageModelBreakdown,
  type UsageReport,
  type UsageReportGranularity,
  type UsageReportRow,
  type UsageTokenCounts,
} from '../../../../../../packages/types/src/dev-runtime'
import { CcusageInstallError, type CcusageInstaller } from '../../ccusage/install'
import type { UsageAdapter, UsageAdapterResult, UsageObservation } from './contract'
import { priceRow, type OnlinePrices, type PriceLookup } from './online-prices'
import { withTelemetryOptOut } from '../../telemetry-opt-out'

/** One scan is bounded: a hung or runaway run is killed and reported, never awaited forever. */
const CCUSAGE_TIMEOUT_MS = 180_000
/** The largest stdout accepted (a year of sessions on a busy machine is a few MiB). */
const CCUSAGE_OUTPUT_CAP_BYTES = 32 * 1024 * 1024
/** A cached report is served for this long before a request rescans. */
const CCUSAGE_CACHE_MS = 5 * 60_000
/** The most models one agent's row may carry (the wire decoder refuses more). */
const MODELS_PER_AGENT = 64

export class UsageHostError extends Error {
  constructor(
    readonly code: 'capability_unavailable' | 'invalid_state' | 'unavailable' | 'timeout',
    message: string
  ) {
    super(message)
    this.name = 'UsageHostError'
  }
}

type CcusageRunResult = Readonly<{
  exitCode: number
  stdout: string
  stderr: string
}>
export type CcusageRun = (
  binary: string,
  args: readonly string[],
  /** Aborted when Usage is turned off: the child is killed and its partial output dropped. */
  signal?: AbortSignal,
  env?: Readonly<Record<string, string>>
) => Promise<CcusageRunResult>

const turnedOff = () => new UsageHostError('unavailable', 'Usage was turned off')

/** Argv-only, bounded spawn: no shell, a timeout, a stdout cap, and an abort. */
function spawnCcusage(
  binary: string,
  args: readonly string[],
  signal?: AbortSignal,
  env?: Readonly<Record<string, string>>
): Promise<CcusageRunResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(turnedOff())
      return
    }
    const child = spawn(binary, [...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: withTelemetryOptOut({ ...process.env, ...env, NO_COLOR: '1', FORCE_COLOR: '0' }),
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    const finish = (error: Error | undefined, result?: CcusageRunResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(result!)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new UsageHostError('timeout', 'ccusage did not finish within its time limit'))
    }, CCUSAGE_TIMEOUT_MS)
    const onAbort = () => {
      child.kill('SIGKILL')
      out.length = 0
      finish(turnedOff())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > CCUSAGE_OUTPUT_CAP_BYTES) {
        child.kill('SIGKILL')
        finish(new UsageHostError('invalid_state', 'ccusage output exceeded its size limit'))
        return
      }
      out.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      errBytes += chunk.length
      if (errBytes <= 64 * 1024) err.push(chunk)
    })
    child.on('error', (error) => finish(error))
    child.on('close', (code) =>
      finish(undefined, {
        exitCode: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      })
    )
  })
}

// ---------- strict parsing of ccusage's unified JSON ----------

type Json = Record<string, unknown>

function drift(path: string, expected: string): never {
  throw new UsageHostError(
    'invalid_state',
    `ccusage output changed shape at ${path}: expected ${expected}`
  )
}

function obj(value: unknown, path: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) drift(path, 'an object')
  return value as Json
}

function arr(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) drift(path, 'an array')
  return value
}

function num(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    drift(path, 'a non-negative number')
  return value
}

function str(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) drift(path, 'a string')
  return value
}

const tokens = (value: unknown, path: string) => String(Math.round(num(value, path)))
const micros = (value: unknown, path: string) => String(Math.round(num(value, path) * 1_000_000))

function tokenCounts(item: Json, path: string, cost: unknown, costPath: string): UsageTokenCounts {
  return {
    inputTokens: tokens(item.inputTokens, `${path}.inputTokens`),
    outputTokens: tokens(item.outputTokens, `${path}.outputTokens`),
    cacheCreationTokens: tokens(item.cacheCreationTokens, `${path}.cacheCreationTokens`),
    cacheReadTokens: tokens(item.cacheReadTokens, `${path}.cacheReadTokens`),
    totalTokens: tokens(
      item.totalTokens ??
        num(item.inputTokens, `${path}.inputTokens`) +
          num(item.outputTokens, `${path}.outputTokens`) +
          num(item.cacheCreationTokens, `${path}.cacheCreationTokens`) +
          num(item.cacheReadTokens, `${path}.cacheReadTokens`),
      `${path}.totalTokens`
    ),
    costMicros: micros(cost, costPath),
  }
}

function parseModels(value: unknown, path: string): UsageModelBreakdown[] {
  return arr(value, path).map((entry, index) => {
    const at = `${path}[${index}]`
    const item = obj(entry, at)
    return {
      model: str(item.modelName, `${at}.modelName`).slice(0, 256),
      ...tokenCounts(item, at, item.cost, `${at}.cost`),
    }
  })
}

function parseAgent(entry: unknown, path: string): UsageAgentRow {
  const item = obj(entry, path)
  return {
    agent: str(item.agent, `${path}.agent`).slice(0, 64),
    ...tokenCounts(item, path, item.totalCost, `${path}.totalCost`),
    models: parseModels(item.modelBreakdowns, `${path}.modelBreakdowns`).slice(0, MODELS_PER_AGENT),
  }
}

function parseRow(entry: unknown, path: string, session: boolean): UsageReportRow {
  const item = obj(entry, path)
  const metadata = item.metadata === undefined ? undefined : obj(item.metadata, `${path}.metadata`)
  const lastActivity =
    session && metadata?.lastActivity !== undefined
      ? str(metadata.lastActivity, `${path}.metadata.lastActivity`)
      : undefined
  if (lastActivity !== undefined && Number.isNaN(Date.parse(lastActivity)))
    drift(`${path}.metadata.lastActivity`, 'a timestamp')
  // A session row is one agent's session; ccusage omits `agents` there, so the row is its own.
  const agents =
    item.agents === undefined
      ? session
        ? [parseAgent(item, path)]
        : drift(`${path}.agents`, 'the per-agent breakdown (--by-agent)')
      : arr(item.agents, `${path}.agents`).map((agent, index) =>
          parseAgent(agent, `${path}.agents[${index}]`)
        )
  return {
    period: str(item.period, `${path}.period`).slice(0, 256),
    ...(lastActivity !== undefined ? { lastActivity: new Date(lastActivity).toISOString() } : {}),
    ...tokenCounts(item, path, item.totalCost, `${path}.totalCost`),
    agents,
  }
}

const SECTION_KEY: Record<Exclude<UsageReportGranularity, 'blocks'>, string> = {
  daily: 'daily',
  weekly: 'weekly',
  monthly: 'monthly',
  session: 'session',
}

export type ParsedSections = Readonly<{
  sections: Partial<Record<Exclude<UsageReportGranularity, 'blocks'>, UsageReportRow[]>>
  totals: UsageTokenCounts
  unpricedModels: string[]
}>

/** Parses `ccusage daily --json --by-agent --sections …`; every requested section must be present. */
export function parseUnifiedReport(
  stdout: string,
  wanted: readonly Exclude<UsageReportGranularity, 'blocks'>[]
): ParsedSections {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    throw new UsageHostError('invalid_state', 'ccusage did not print JSON')
  }
  const root = obj(body, '$')
  if ('type' in root || 'data' in root)
    drift('$', 'the unified report (this is the legacy {type,data} shape)')
  const sections: ParsedSections['sections'] = {}
  for (const granularity of wanted) {
    const key = SECTION_KEY[granularity]
    sections[granularity] = arr(root[key], `$.${key}`).map((row, index) =>
      parseRow(row, `$.${key}[${index}]`, granularity === 'session')
    )
  }
  const totals = obj(root.totals, '$.totals')
  const unpriced =
    totals.unpricedModels === undefined
      ? []
      : arr(totals.unpricedModels, '$.totals.unpricedModels').map((model, index) =>
          str(model, `$.totals.unpricedModels[${index}]`).slice(0, 256)
        )
  return {
    sections,
    totals: tokenCounts(totals, '$.totals', totals.totalCost, '$.totals.totalCost'),
    unpricedModels: unpriced.slice(0, 256),
  }
}

/** Parses `ccusage blocks --json` (Claude Code's 5-hour windows; the legacy per-block shape). */
export function parseBlocksReport(stdout: string): UsageBlock[] {
  let body: unknown
  try {
    body = JSON.parse(stdout)
  } catch {
    throw new UsageHostError('invalid_state', 'ccusage did not print JSON')
  }
  const root = obj(body, '$')
  return arr(root.blocks, '$.blocks').map((entry, index) => {
    const at = `$.blocks[${index}]`
    const item = obj(entry, at)
    const time = (key: string) => {
      const value = str(item[key], `${at}.${key}`)
      if (Number.isNaN(Date.parse(value))) drift(`${at}.${key}`, 'a timestamp')
      return new Date(value).toISOString()
    }
    const active = item.isActive === true
    const burn =
      item.burnRate === undefined || item.burnRate === null
        ? undefined
        : obj(item.burnRate, `${at}.burnRate`)
    const projection =
      item.projection === undefined || item.projection === null
        ? undefined
        : obj(item.projection, `${at}.projection`)
    return {
      id: str(item.id, `${at}.id`).slice(0, 64),
      startTime: time('startTime'),
      endTime: time('endTime'),
      ...(typeof item.actualEndTime === 'string' ? { actualEndTime: time('actualEndTime') } : {}),
      active,
      gap: item.isGap === true,
      totalTokens: tokens(item.totalTokens, `${at}.totalTokens`),
      costMicros: micros(item.costUSD, `${at}.costUSD`),
      models: arr(item.models, `${at}.models`)
        .map((model, i) => str(model, `${at}.models[${i}]`).slice(0, 256))
        .slice(0, 64),
      ...(active && burn
        ? {
            burnRateCostMicrosPerHour: micros(burn.costPerHour, `${at}.burnRate.costPerHour`),
          }
        : {}),
      ...(active && projection
        ? {
            projection: {
              costMicros: micros(projection.totalCost, `${at}.projection.totalCost`),
              totalTokens: tokens(projection.totalTokens, `${at}.projection.totalTokens`),
              remainingMinutes: Math.round(
                num(projection.remainingMinutes, `${at}.projection.remainingMinutes`)
              ),
            },
          }
        : {}),
    }
  })
}

// ---------- the host ----------

/** The folders ccusage reads by default, as display paths; shown in the consent sheet. */
const CCUSAGE_SOURCE_FOLDERS = [
  '~/.claude/projects',
  '~/.codex/sessions',
  '~/.pi/agent/sessions',
  '~/.local/share/opencode',
  '~/.local/share/amp',
  '~/.factory (Droid)',
  '~/.gemini',
  '~/.qwen',
  '~/.kimi',
  '~/.copilot',
  '~/.goose',
  '~/.hermes',
  '~/.kilocode',
  '~/.grok',
] as const

/** Another provider account a harness runs under (provider-profiles.ts), with its own config home. */
export type UsageAccountHome = Readonly<{
  family: 'claude-code' | 'codex' | 'gemini'
  home: string
}>

/**
 * The environment that has ccusage read the other accounts' transcripts beside the machine's own.
 * Each variable replaces ccusage's default folders, so those are named too. ccusage refuses to run
 * when no Claude folder named has transcripts, so an account that never ran is left out.
 */
export function accountHomesEnv(
  accounts: readonly UsageAccountHome[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir()
): Record<string, string> {
  const added = (family: UsageAccountHome['family'], ...path: string[]) =>
    accounts
      .filter((account) => account.family === family)
      .map((account) => join(account.home, ...path))
  const claude = added('claude-code').filter((folder) => existsSync(join(folder, 'projects')))
  const codex = added('codex')
  const gemini = added('gemini', '.gemini')
  const list = (own: string | undefined, defaults: readonly string[], more: readonly string[]) =>
    [...(own ? [own] : defaults), ...more].join(',')
  return {
    ...(claude.length > 0
      ? {
          CLAUDE_CONFIG_DIR: list(
            env.CLAUDE_CONFIG_DIR,
            [join(env.XDG_CONFIG_HOME || join(home, '.config'), 'claude'), join(home, '.claude')],
            claude
          ),
        }
      : {}),
    ...(codex.length > 0
      ? { CODEX_HOME: list(env.CODEX_HOME, [join(home, '.codex')], codex) }
      : {}),
    ...(gemini.length > 0
      ? { GEMINI_DATA_DIR: list(env.GEMINI_DATA_DIR, [join(home, '.gemini')], gemini) }
      : {}),
  }
}

const ACCOUNT_FAMILY_NAMES = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini',
} as const satisfies Record<UsageAccountHome['family'], string>

export type UsageReportRequest = Readonly<{
  granularity: UsageReportGranularity
  since?: string
  until?: string
  agents?: readonly string[]
  timezone?: string
  onlinePrices?: boolean
  refresh?: boolean
}>

export type CcusageHostInput = Readonly<{
  /** Installs and verifies the pinned ccusage in Adea's data folder (ccusage/install.ts). */
  installer: CcusageInstaller
  /** Where the opt-in is stored (`<data>/usage/ccusage.json`). */
  statePath: string
  run?: CcusageRun
  now?: () => number
  /** The machine's IANA zone; reports group days in it unless a request names another. */
  defaultTimezone?: () => string
  /** Extra pi-agent session folders (`--pi-path`), e.g. a Pi agent dir outside ~/.pi. */
  piSessionDirs?: () => readonly string[]
  /** The other provider accounts on this machine, whose sessions count too. */
  accountHomes?: () => readonly UsageAccountHome[]
  /** Called after the opt-in changes, e.g. so Agents & usage drops its cached ccusage rows. */
  onEnabledChange?: (enabled: boolean) => void
  /** Where finished scans are saved (`<data>/usage/scans`); omitted, scans live in memory only. */
  scanDir?: string
  /** The models.dev catalog for online prices; omitted, online prices change nothing. */
  onlinePrices?: OnlinePrices
}>

export type CcusageHost = Readonly<{
  status(): UsageAppState
  /** Turning on installs the pinned ccusage first; a failed install leaves Usage off. */
  setEnabled(enabled: boolean): Promise<UsageAppState>
  report(request: UsageReportRequest): Promise<UsageReport>
  /** The `dev.resources.usage` adapter: per-agent 30-day estimates, only while enabled. */
  adapter: UsageAdapter
}>

/** A key's last finished scan (`value`, `finishedAt`) and the scan running for it, if any.
 *  `abort` kills the running one when Usage is turned off. */
type CacheEntry = {
  value?: ParsedSections | UsageBlock[]
  finishedAt?: number
  job?: Promise<ParsedSections | UsageBlock[]>
  abort?: AbortController
}

const DATE = /^\d{4}-\d{2}-\d{2}$/
const ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/
/** A zone ccusage accepts: one this runtime's Intl knows (a well-formed but unknown name exits 2). */
function isKnownZone(zone: string): boolean {
  try {
    return Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone.length > 0
  } catch {
    return false
  }
}
/** `YYYY-MM-DD` of `at` in `timeZone`. */
function dayIn(at: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at)
}

function sum(rows: readonly UsageTokenCounts[]): UsageTokenCounts {
  const keys = [
    'inputTokens',
    'outputTokens',
    'cacheCreationTokens',
    'cacheReadTokens',
    'totalTokens',
    'costMicros',
  ] as const
  const total = Object.fromEntries(keys.map((key) => [key, 0n])) as Record<
    (typeof keys)[number],
    bigint
  >
  for (const row of rows) for (const key of keys) total[key] += BigInt(row[key])
  return Object.fromEntries(keys.map((key) => [key, total[key].toString()])) as UsageTokenCounts
}

function installFailure(error: unknown): UsageHostError {
  if (error instanceof CcusageInstallError)
    return new UsageHostError(
      error.code === 'ccusage_install_failed' ? 'unavailable' : 'capability_unavailable',
      `${error.code}: ${error.message}`
    )
  return new UsageHostError(
    'unavailable',
    error instanceof Error ? error.message : 'ccusage is unavailable'
  )
}

// ---------- slicing one scan into a requested range ----------

const inRange = (day: string, since?: string, until?: string) =>
  (since === undefined || day >= since) && (until === undefined || day <= until)

/** The Monday that starts `day`'s week (ccusage's weekly periods start on Monday). */
function mondayOf(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
  return date.toISOString().slice(0, 10)
}

/** The day `count` calendar days before `day`; 24-hour steps drift where a clock change falls. */
function daysBefore(day: string, count: number): string {
  const date = new Date(`${day}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - count)
  return date.toISOString().slice(0, 10)
}

/** Groups by appending in place; a copied array per value made grouping quadratic. */
function appendTo<K, V>(groups: Map<K, V[]>, key: K, value: V): void {
  const group = groups.get(key)
  if (group) group.push(value)
  else groups.set(key, [value])
}

/** Several rows of one period merged: per agent, and per model within each agent. */
function mergeRows(period: string, rows: readonly UsageReportRow[]): UsageReportRow {
  const byAgent = new Map<string, UsageAgentRow[]>()
  for (const row of rows) for (const agent of row.agents) appendTo(byAgent, agent.agent, agent)
  const agents = [...byAgent].map(([agent, parts]): UsageAgentRow => {
    const byModel = new Map<string, UsageModelBreakdown[]>()
    for (const part of parts) for (const model of part.models) appendTo(byModel, model.model, model)
    return {
      agent,
      ...sum(parts),
      // A row carries this many models at most; a long range keeps the most used.
      models: [...byModel]
        .map(([model, items]) => ({ model, ...sum(items) }))
        .toSorted((a, b) => Number(BigInt(b.totalTokens) - BigInt(a.totalTokens)))
        .slice(0, MODELS_PER_AGENT),
    }
  })
  return { period, ...sum(agents), agents }
}

/**
 * One full-history scan cut to [since, until] (days in the report's zone). Days and sessions are
 * filtered; weeks and months are rebuilt from the kept days, so a range that starts mid-week
 * counts only its own days, as ccusage itself does with `--since`.
 */
function sliceSections(
  parsed: ParsedSections,
  since: string | undefined,
  until: string | undefined,
  timezone: string
): ParsedSections {
  if (since === undefined && until === undefined) return parsed
  const days = (parsed.sections.daily ?? []).filter((row) => inRange(row.period, since, until))
  const group = (key: (day: string) => string) => {
    const buckets = new Map<string, UsageReportRow[]>()
    for (const row of days) appendTo(buckets, key(row.period), row)
    return [...buckets].map(([period, rows]) => mergeRows(period, rows))
  }
  const sessions = (parsed.sections.session ?? []).filter(
    (row) =>
      row.lastActivity !== undefined &&
      inRange(dayIn(Date.parse(row.lastActivity), timezone), since, until)
  )
  return {
    sections: {
      daily: days,
      weekly: group(mondayOf),
      monthly: group((day) => day.slice(0, 7)),
      session: sessions,
    },
    totals: sum(days),
    unpricedModels: parsed.unpricedModels,
  }
}

export function createCcusageHost(input: CcusageHostInput): CcusageHost {
  const run = input.run ?? spawnCcusage
  const now = input.now ?? Date.now
  const defaultTimezone =
    input.defaultTimezone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  const cache = new Map<string, CacheEntry>()
  // The latest opt-in request: an enable still installing must not overwrite a later choice.
  let intent = 0
  let intended: boolean | undefined

  const accountHomes = () => input.accountHomes?.() ?? []

  const readEnabled = (): boolean => {
    try {
      if (!existsSync(input.statePath)) return false
      const stored = JSON.parse(readFileSync(input.statePath, 'utf8')) as {
        enabled?: unknown
      }
      return stored.enabled === true
    } catch {
      return false
    }
  }

  const binaryState = (): UsageBinaryState => {
    try {
      return input.installer.verified() ? 'ready' : 'missing'
    } catch {
      return 'digest_mismatch'
    }
  }

  const status = (): UsageAppState => ({
    enabled: readEnabled(),
    engine: {
      name: 'ccusage',
      version: input.installer.version(),
      state: binaryState(),
    },
    sources: [
      ...CCUSAGE_SOURCE_FOLDERS,
      ...new Set(
        accountHomes().map(({ family }) => `Your other ${ACCOUNT_FAMILY_NAMES[family]} accounts`)
      ),
    ],
  })

  function removeDownload(): void {
    try {
      input.installer.remove()
    } catch {
      // Windows keeps a running binary locked. The opt-out is saved, so what is left never runs.
    }
  }

  async function exec(args: readonly string[], signal?: AbortSignal): Promise<string> {
    let binary: string
    try {
      // After an Adea update ships a newer lockfile, the first report reinstalls.
      binary = input.installer.verified() ?? (await input.installer.install())
    } catch (error) {
      throw installFailure(error)
    }
    if (signal?.aborted) {
      // Turned off while that install ran: it leaves nothing behind, unless Usage is on again.
      if (intended === false) removeDownload()
      throw turnedOff()
    }
    let result: CcusageRunResult
    try {
      result = await run(binary, args, signal, accountHomesEnv(accountHomes()))
    } catch (error) {
      throw signal?.aborted ? turnedOff() : error
    }
    if (signal?.aborted) throw turnedOff()
    if (result.exitCode !== 0)
      throw new UsageHostError(
        'unavailable',
        `ccusage exited with ${result.exitCode}: ${result.stderr.trim().slice(0, 512) || 'no message'}`
      )
    return result.stdout
  }

  /** One scan per zone, always offline: no `--since`/`--until` (a range costs ccusage about the
   *  same as all history), so every period, range and price mode is sliced from the same result. */
  function common(timezone: string): string[] {
    return ['--json', '--timezone', timezone, '--offline']
  }

  const scanFile = (key: string) =>
    input.scanDir
      ? join(input.scanDir, `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`)
      : undefined

  /** A scan saved by an earlier run of the app, or nothing. */
  function fromDisk(key: string): CacheEntry | undefined {
    const file = scanFile(key)
    if (!file || !existsSync(file)) return undefined
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as {
        key?: unknown
        finishedAt?: unknown
        value?: unknown
      }
      if (saved.key !== key || typeof saved.finishedAt !== 'number' || !saved.value)
        return undefined
      return {
        value: saved.value as ParsedSections | UsageBlock[],
        finishedAt: saved.finishedAt,
      }
    } catch {
      return undefined
    }
  }

  function toDisk(key: string, entry: CacheEntry): void {
    const file = scanFile(key)
    if (!file || !readEnabled()) return
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(
        file,
        JSON.stringify({
          key,
          finishedAt: entry.finishedAt,
          value: entry.value,
        }),
        { mode: 0o600 }
      )
    } catch {
      // Unsaved, the next launch scans again.
    }
  }

  /**
   * Resolves a scan's value and when it finished (the report's `generatedAt`). A saved scan is
   * answered at once; past the cache window a fresh scan starts behind it. Only `refresh` waits
   * for a new scan. A running scan is always joined: scans take about a minute.
   */
  async function cached<T extends ParsedSections | UsageBlock[]>(
    key: string,
    refresh: boolean,
    load: (signal: AbortSignal) => Promise<T>
  ): Promise<{ value: T; finishedAt: number }> {
    let entry = cache.get(key)
    if (!entry) {
      entry = fromDisk(key) ?? {}
      cache.set(key, entry)
    }
    const current = entry
    const start = () => {
      if (current.job) return current.job
      const abort = new AbortController()
      current.abort = abort
      current.job = load(abort.signal)
      current.job.then(
        (value) => {
          if (abort.signal.aborted) return
          current.value = value
          current.finishedAt = now()
          toDisk(key, current)
        },
        () => {
          if (current.value === undefined && cache.get(key) === current) cache.delete(key)
        }
      )
      void current.job
        .finally(() => {
          if (current.abort === abort) {
            current.job = undefined
            current.abort = undefined
          }
        })
        .catch(() => undefined)
      return current.job
    }
    if (current.value === undefined || refresh) {
      const value = (await start()) as T
      return { value, finishedAt: current.finishedAt ?? now() }
    }
    if (current.finishedAt === undefined || now() - current.finishedAt >= CCUSAGE_CACHE_MS)
      void start().catch(() => undefined)
    return {
      value: current.value as T,
      finishedAt: current.finishedAt ?? now(),
    }
  }

  /** Online prices for the models the bundled list lacks, on every section and the totals. */
  function priced(parsed: ParsedSections, lookup: PriceLookup | undefined): ParsedSections {
    if (!lookup || parsed.unpricedModels.length === 0) return parsed
    const unpriced = new Set(parsed.unpricedModels)
    const known = parsed.unpricedModels.filter((model) => lookup(model) !== undefined)
    if (known.length === 0) return parsed
    let added = 0n
    const sections: ParsedSections['sections'] = {}
    for (const [granularity, rows] of Object.entries(parsed.sections) as [
      keyof ParsedSections['sections'],
      UsageReportRow[],
    ][]) {
      sections[granularity] = rows.map((row) => {
        const result = priceRow(row, unpriced, lookup)
        if (granularity === 'daily') added += result.added
        return result.row
      })
    }
    return {
      sections,
      totals: {
        ...parsed.totals,
        costMicros: (BigInt(parsed.totals.costMicros) + added).toString(),
      },
      unpricedModels: parsed.unpricedModels.filter((model) => lookup(model) === undefined),
    }
  }

  async function report(request: UsageReportRequest): Promise<UsageReport> {
    if (!readEnabled())
      throw new UsageHostError(
        'capability_unavailable',
        'Usage is off; turn it on in the App Library'
      )
    for (const [name, value] of [
      ['since', request.since],
      ['until', request.until],
    ] as const)
      if (value !== undefined && !DATE.test(value))
        throw new UsageHostError('invalid_state', `${name} must be YYYY-MM-DD`)
    const timezone = request.timezone ?? defaultTimezone()
    if (!ZONE.test(timezone) || !isKnownZone(timezone))
      throw new UsageHostError('invalid_state', 'timezone is not an IANA zone')
    const base = common(timezone)
    const key = JSON.stringify([base, request.granularity === 'blocks'])
    const refresh = request.refresh === true
    const header = {
      basis: 'local_transcript_estimate' as const,
      engine: { name: 'ccusage' as const, version: input.installer.version() },
      generatedAt: new Date(now()).toISOString(),
      timezone,
      offlinePrices: request.onlinePrices !== true,
      ...(request.since ? { since: request.since } : {}),
      ...(request.until ? { until: request.until } : {}),
    }

    if (request.granularity === 'blocks') {
      const scanned = await cached(key, refresh, async (signal) =>
        parseBlocksReport(await exec(['blocks', ...base], signal))
      )
      const blocks = scanned.value.filter((block) =>
        inRange(dayIn(Date.parse(block.startTime), timezone), request.since, request.until)
      )
      header.generatedAt = new Date(scanned.finishedAt).toISOString()
      const kept = blocks.slice(-USAGE_REPORT_MAX_ROWS)
      const totals = kept.reduce(
        (total, block) => ({
          tokens: total.tokens + BigInt(block.totalTokens),
          cost: total.cost + BigInt(block.costMicros),
        }),
        { tokens: 0n, cost: 0n }
      )
      return {
        granularity: 'blocks',
        ...header,
        agents: kept.length > 0 ? ['claude'] : [],
        rows: [],
        omittedRows: blocks.length - kept.length,
        totals: {
          inputTokens: '0',
          outputTokens: '0',
          cacheCreationTokens: '0',
          cacheReadTokens: '0',
          totalTokens: totals.tokens.toString(),
          costMicros: totals.cost.toString(),
        },
        unpricedModels: [],
        blocks: kept,
      }
    }

    const piDirs = input.piSessionDirs?.() ?? []
    const scanned = await cached(key, refresh, async (signal) =>
      parseUnifiedReport(
        await exec(
          [
            'daily',
            ...base,
            '--by-agent',
            '--sections',
            'daily,weekly,monthly,session',
            ...(piDirs.length > 0 ? ['--pi-path', piDirs.join(',')] : []),
          ],
          signal
        ),
        ['daily', 'weekly', 'monthly', 'session']
      )
    )
    const lookup = request.onlinePrices === true ? await input.onlinePrices?.lookup() : undefined
    const parsed = sliceSections(
      priced(scanned.value, lookup),
      request.since,
      request.until,
      timezone
    )
    header.generatedAt = new Date(scanned.finishedAt).toISOString()
    const wanted = request.agents && request.agents.length > 0 ? new Set(request.agents) : undefined
    let rows = parsed.sections[request.granularity] ?? []
    if (wanted) {
      rows = rows
        .map((row) => {
          const agents = row.agents.filter((agent) => wanted.has(agent.agent))
          return { ...row, ...sum(agents), agents }
        })
        .filter((row) => row.agents.length > 0)
    }
    if (request.granularity === 'session')
      rows = rows.toSorted((a, b) => (a.lastActivity ?? '').localeCompare(b.lastActivity ?? ''))
    const kept = rows.slice(-USAGE_REPORT_MAX_ROWS)
    // ccusage names every model without a price in all history; the report names its own.
    const used = new Set(
      (request.granularity === 'session' && !wanted ? (parsed.sections.daily ?? []) : rows).flatMap(
        (row) => row.agents.flatMap((agent) => agent.models.map((model) => model.model))
      )
    )
    const agents = [
      ...new Set(rows.flatMap((row) => row.agents.map((agent) => agent.agent))),
    ].toSorted()
    return {
      granularity: request.granularity,
      ...header,
      agents,
      rows: kept,
      omittedRows: rows.length - kept.length,
      totals: wanted ? sum(rows) : parsed.totals,
      unpricedModels: parsed.unpricedModels.filter((model) => used.has(model)),
    }
  }

  async function setEnabled(enabled: boolean): Promise<UsageAppState> {
    // Turning Usage off clears every saved result and deletes the download; turning it on
    // installs first, so a failed install (offline, checksum mismatch) leaves Usage off.
    // Turning off stops any scan still reading transcripts and drops what it read.
    for (const entry of cache.values()) entry.abort?.abort()
    cache.clear()
    if (input.scanDir) rmSync(input.scanDir, { recursive: true, force: true })
    const mine = ++intent
    intended = enabled
    if (enabled) {
      try {
        // A verified install is kept; only a missing or outdated one is (re)installed.
        // A tampered or unreadable install throws in verified(): reinstall it.
        let kept: string | undefined
        try {
          kept = input.installer.verified()
        } catch {
          kept = undefined
        }
        if (!kept) await input.installer.install()
      } catch (error) {
        if (mine !== intent) return status()
        throw installFailure(error)
      }
      // Turned off (or on again) while this install ran: the later choice stands. If it was off,
      // remove what this install just wrote.
      if (mine !== intent) {
        if (intended === false) removeDownload()
        return status()
      }
    }
    mkdirSync(dirname(input.statePath), { recursive: true, mode: 0o700 })
    writeFileSync(input.statePath, `${JSON.stringify({ enabled })}\n`, {
      mode: 0o600,
    })
    if (!enabled) removeDownload()
    input.onEnabledChange?.(enabled)
    return status()
  }

  const adapter: UsageAdapter = {
    provider: 'ccusage',
    source: 'local_transcript_estimate',
    async fetchUsage(): Promise<UsageAdapterResult> {
      // Not opted in: truthfully nothing to report, and no transcript is read.
      if (!readEnabled()) return { ok: true, observations: [] }
      const until = new Date(now())
      // Days in the same zone the report groups by, so "the last 30 days" ends today here.
      const zone = defaultTimezone()
      const today = dayIn(until.getTime(), zone)
      const since = daysBefore(today, 29)
      let monthly: UsageReport
      try {
        monthly = await report({
          granularity: 'daily',
          since,
          until: today,
        })
      } catch (error) {
        return {
          ok: false,
          code: error instanceof UsageHostError ? error.code : 'unavailable',
          message: error instanceof Error ? error.message : 'ccusage failed',
        }
      }
      const byAgent = new Map<string, UsageTokenCounts[]>()
      for (const row of monthly.rows)
        for (const agent of row.agents) appendTo(byAgent, agent.agent, agent)
      const period = { from: new Date(`${since}T00:00:00Z`).toISOString(), to: until.toISOString() }
      const observations: UsageObservation[] = [...byAgent].map(([agent, rows]) => {
        const total = sum(rows)
        return {
          ownerId: 'usage:ccusage',
          provider: `ccusage:${agent}`,
          quantity: total.totalTokens,
          unit: 'tokens',
          costMicros: total.costMicros,
          confidence: 'estimated',
          accountLabel: 'Last 30 days',
          period,
          expiresInSeconds: CCUSAGE_CACHE_MS / 1000,
          capturedAtMs: Date.parse(monthly.generatedAt),
        }
      })
      return { ok: true, observations }
    },
  }

  return { status, setEnabled, report, adapter }
}

/** The default opt-in file under the runtime data dir. */
export function ccusageStatePath(dataDir: string): string {
  return join(dataDir, 'usage', 'ccusage.json')
}
