// Plan usage left for the coding subscriptions on this machine (Home › Usage left, Settings ›
// Providers › Usage limits). Each provider is read the way its own tool reads it, from the sign-in
// that tool already keeps here, and asked only of that provider:
//
// - Claude: Claude Code's OAuth sign-in (the "Claude Code-credentials" Keychain item on macOS,
//   `~/.claude/.credentials.json` elsewhere) → api.anthropic.com/api/oauth/usage.
// - ChatGPT: Codex's sign-in (`~/.codex/auth.json`) → chatgpt.com/backend-api/wham/usage, falling
//   back to the rate limits Codex wrote into its newest session log.
// - Antigravity: the unmodified `agy` CLI (`agy usage --json`), opt-in via Connect and read only
//   on-demand (cached, no background polling, never reads Google tokens or calls Google endpoints).
// - Cursor: the Cursor app's sign-in (`state.vscdb`, `cursorAuth/accessToken`) or a pasted session
//   cookie → cursor.com/api/usage-summary.
// - OpenCode Go: a pasted key, `OPENCODE_API_KEY` or OpenCode's own login (`auth.json`) →
//   opencode.ai/zen/go/v1/usage.
//
// Adea never refreshes or rewrites another tool's sign-in. An expired one offers a button that asks
// the tool itself to renew it: Claude Code refreshes its own token on its next request (a one-line
// `claude -p` on Haiku), and when that cannot work the tool's own browser sign-in opens
// (`claude auth login`, `codex login`). Adea does not spend the refresh token itself: it is
// single-use, so doing so would sign the tool out. Instead every read takes the sign-in afresh from
// where the tool keeps it, so a token the tool rotated is picked up on the next read.
//
// A sign-in kept in a plain file the tool owns (Codex's `auth.json`, Claude Code's
// `.credentials.json` on Linux and Windows) is read once Home asks, with no click, since reading it
// prompts nothing; each row can be turned off in Settings, and that choice is kept. The macOS
// Keychain item waits for one Connect click (it may prompt), which is remembered across restarts
// and updates. Results (never credentials) are cached in memory and on disk so Home draws at once
// after a restart, and the last good reading stays on Home, with its age, while a later read fails:
// an expired token waiting for its tool to renew it, a network error (retried with backoff), or a
// Keychain read refused for a moment.
//
// Separate provider accounts (provider-profiles.ts, adea#403) are read the same way, each from its
// own config home, as their own rows; a row whose provider account ids match an earlier row's is
// marked `sameAccountAs` and counted once on Home.
//
// An isolated profile (`ADEA_PROFILE`, or an `ADEA_DATA_DIR` other than the default install's: an
// acceptance or certification run beside the real install) never touches the machine's real
// sign-ins: not the Keychain, not another tool's files, not an environment key, and it never runs
// another tool's sign-in. Only a key or cookie pasted into that profile is used. The Adea (Dev)
// developer app keeps its own data directory but is the developer's own app on their own machine,
// so it reads them like the default install (`readsHostSignIns` in desktop-profile.ts).
import { createHash } from 'node:crypto'
import { writeFileDurably } from './durable-file'
import { envPath, joinPathList, withPath } from './env-path'
import { readJsonStateForUpdate } from './json-state-file'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { harnessFamilySpec } from './dev-runtime/discovery/families'
import {
  claudeAccountIdentity,
  claudeKeychainService,
  codexAccountIdentity,
  type ProviderAccountIdentity,
} from './provider-profiles'
import { accountCredentialEnv, withoutEnv } from './provider-credential-env'
import { resolveExecutable } from './dev-runtime/discovery/probe'
import { defaultPathProbe } from './dev-runtime/discovery/source'
import { withTelemetryOptOut } from './telemetry-opt-out'
import {
  peerUsageSnapshot,
  type PeerUsageSnapshot,
} from '../../../../packages/types/src/peer-usage-limits'

/** How much of a Codex rollout file one backwards read takes. */
const CODEX_ROLLOUT_CHUNK_BYTES = 256 * 1024

export const USAGE_LIMIT_PROVIDERS = [
  'claude',
  'codex',
  'antigravity',
  'cursor',
  'opencode',
  'minimax',
  'deepseek',
  'openrouter',
  'moonshot',
  'kilo',
] as const
export type UsageLimitProvider = (typeof USAGE_LIMIT_PROVIDERS)[number]
type UsageLimitKind = 'subscription' | 'api_credits'

type UsageLimitBalance = Readonly<{
  /** Remaining credit/cash balance in `currency`. */
  remaining: number
  /** ISO currency code (`USD`, `CNY`, …) or `credits`. */
  currency: string
  /** Spend cap or total credit pool when the provider reports one. */
  limit?: number
  /** Amount spent so far in `currency`. */
  spent?: number
}>

export type UsageLimitWindow = Readonly<{
  /** `5h`, `week`, `month`, `week-opus`, … */
  id: string
  label: string
  /** 0–100. */
  usedPercent: number
  resetsAt?: string
  /** What the window meters, when its length says (#420): a session, a week or a month. */
  kind?: UsageWindowKind
  /** The window's length, when the provider reported it or it is fixed (Claude's five hours). */
  windowSeconds?: number
  /** The model family the window meters alone (`opus`, `sonnet`); absent for the whole account. */
  modelFamily?: string
}>

/** The kinds of window a provider meters (adapted from T3 Code's usage window kinds). */
type UsageWindowKind = 'session' | 'weekly' | 'monthly' | 'other'

type UsageLimitState = 'ok' | 'off' | 'missing' | 'expired' | 'error'

/** One provider's row; the renderer's `UsageLimitAccount` (workspace-ui platform.ts) matches it. */
type UsageLimitAccount = Readonly<{
  provider: UsageLimitProvider
  kind: UsageLimitKind
  /** Provider family key used to align subscription and API columns on Home. */
  family: string
  label: string
  /** Where the sign-in comes from, as the person knows it. */
  source: string
  /** A sign-in or key was found on this machine. */
  detected: boolean
  /** Shown on Home (read). */
  connected: boolean
  /** Reading needs a click first (a Keychain prompt). */
  needsConsent: boolean
  /** A key or cookie can be pasted in Settings. */
  acceptsKey: boolean
  /** A pasted key is stored for this provider. */
  hasKey: boolean
  state: UsageLimitState
  /** What the row's sign-in button does: renew an expired sign-in, or sign in from scratch. */
  renew?: UsageLimitRenew
  plan?: string
  message?: string
  windows: readonly UsageLimitWindow[]
  /** Credit/cash balance for API-key providers (e.g. DeepSeek, OpenRouter, Moonshot, Kilo). */
  balance?: UsageLimitBalance
  /** When `windows` were read. */
  fetchedAt?: string
  /** `windows` are the last good reading; the latest read failed (`state` and `message` say why). */
  stale?: boolean
  /** Where the figures come from: the provider's own answer, or the tool's last session log. */
  basis?: 'provider' | 'session_log'
  /** An isolated provider account's row (adea#403); absent for the machine's own sign-in. */
  profileId?: string
  profileLabel?: string
  /** Whether the provider's own account ids were read (never a name or an email). */
  identity?: 'verified' | 'unverified'
  /** Digest of those ids: equal for the same account on any machine. */
  accountKey?: string
  /** This account is already counted by the row with this label: Home shows it once. */
  sameAccountAs?: string
}>

/** One isolated provider account to read limits for (provider-profiles.ts). */
type UsageProfileSource = Readonly<{
  id: string
  family: 'claude-code' | 'codex'
  label: string
  /** The config home its CLI signs in to. Host-internal. */
  home: string
}>

type UsageLimitRenew = 'renew' | 'sign_in'
/** The providers whose own command-line tool can renew or redo their sign-in. */
const RENEWABLE = { claude: 'claude-code', codex: 'codex', antigravity: 'antigravity' } as const
type RenewableProvider = keyof typeof RENEWABLE

type Reading = Readonly<{
  state: UsageLimitState
  plan?: string
  message?: string
  windows: readonly UsageLimitWindow[]
  balance?: UsageLimitBalance
  /**
   * When the figures were last true, where that is before the read: a Codex session log's line.
   * Such a reading never replaces a live one taken after it.
   */
  observedAt?: number
  /** Why the live read failed, for a reading taken from a session log instead. */
  liveFailure?: Readonly<{ state: UsageLimitState; message?: string }>
}>

export type UsageLimitsFetch = (
  url: string,
  init: Readonly<{ headers: Record<string, string>; signal: AbortSignal; redirect: 'error' }>
) => Promise<Readonly<{ status: number; json(): Promise<unknown> }>>

/** A small secret store for pasted keys (the OS credential store in production). */
type UsageLimitsKeyStore = Readonly<{
  get(provider: UsageLimitProvider): string | undefined
  set(provider: UsageLimitProvider, value: string): void
  delete(provider: UsageLimitProvider): void
  flushed?(): Promise<void>
}>

export type UsageLimitsInput = Readonly<{
  /** `<data>/usage`: the connect choices and the last results (no credentials). */
  stateDir: string
  /**
   * Whether the sign-ins other tools keep on this machine may be looked for and read (after
   * Connect). False in an isolated profile: only keys pasted into this profile are used.
   */
  hostSignIns?: boolean
  home?: string
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
  fetch?: UsageLimitsFetch
  now?: () => number
  keys?: UsageLimitsKeyStore
  /** Whether a macOS Keychain item exists, without reading its secret (no prompt). */
  keychainHas?: (service: string) => Promise<boolean>
  /** Reads a macOS Keychain item's secret (may prompt the person). */
  keychainRead?: (service: string) => Promise<string | null>
  /** Reads one value from a SQLite `ItemTable` (Cursor's state.vscdb), read-only. */
  sqliteItem?: (path: string, key: string) => string | undefined
  /** Finds a provider's own command-line tool (`claude`, `codex`, `agy`) on this machine. */
  findCli?: (provider: RenewableProvider) => string | undefined
  /** Runs that tool with a fixed argv and resolves its exit code; tests pass their own. */
  runCli?: (argv: readonly string[], timeoutMs: number, signal?: AbortSignal) => Promise<number>
  /** Runs a CLI with a fixed argv and resolves exit code + stdout/stderr; tests pass their own. */
  runCliOutput?: (
    argv: readonly string[],
    timeoutMs: number
  ) => Promise<Readonly<{ code: number; stdout: string; stderr: string }>>
  /**
   * A tool's browser sign-in ended: what else knows whether it is signed in, such as Dev view's
   * launches, looks again. One that fails leaves the sign-in as it is.
   */
  signedIn?: (harnessId: 'claude-code' | 'codex') => Promise<void>
  /** The isolated provider accounts on this machine (adea#403). */
  profiles?: () => readonly UsageProfileSource[]
}>

export type UsageLimitsHost = Readonly<{
  read(options?: Readonly<{ refresh?: boolean }>): Promise<readonly UsageLimitAccount[]>
  connect(
    provider: UsageLimitProvider,
    connected: boolean,
    key?: string | null,
    profileId?: string
  ): Promise<readonly UsageLimitAccount[]>
  /** The machine's own sign-in's account, for telling a profile it is the same one. */
  systemIdentity(provider: 'claude' | 'codex'): ProviderAccountIdentity
  /**
   * Asks the provider's own tool to renew its sign-in (Claude), or opens its browser sign-in
   * (Claude when renewing cannot work, Codex). Resolves the accounts read afterwards.
   */
  renew(provider: UsageLimitProvider): Promise<readonly UsageLimitAccount[]>
  /** Ends that provider's open renewal, which then resolves the accounts as they are. */
  cancelRenew(provider: UsageLimitProvider): void
}>

const CACHE_MS = 2 * 60_000
/** The longest wait between retries of a provider that keeps failing. */
const MAX_RETRY_MS = 30 * 60_000
/** How long the last good reading stays on Home while reads fail. */
const KEEP_GOOD_MS = 7 * 24 * 60 * 60_000
const REQUEST_TIMEOUT_MS = 10_000
const CLAUDE_KEYCHAIN = 'Claude Code-credentials'
/** Long enough for one short Haiku answer on a slow network. */
const RENEW_TIMEOUT_MS = 90_000
/** How long a browser sign-in may stay open. */
const SIGN_IN_TIMEOUT_MS = 10 * 60_000

const LABELS: Record<UsageLimitProvider, string> = {
  claude: 'Claude',
  codex: 'ChatGPT',
  antigravity: 'Antigravity',
  cursor: 'Cursor',
  opencode: 'OpenCode Go',
  minimax: 'MiniMax',
  deepseek: 'DeepSeek',
  openrouter: 'OpenRouter',
  moonshot: 'Moonshot AI',
  kilo: 'Kilo',
}

const KINDS: Record<UsageLimitProvider, UsageLimitKind> = {
  claude: 'subscription',
  codex: 'subscription',
  antigravity: 'subscription',
  cursor: 'subscription',
  opencode: 'subscription',
  minimax: 'subscription',
  deepseek: 'api_credits',
  openrouter: 'api_credits',
  moonshot: 'api_credits',
  kilo: 'api_credits',
}

const FAMILIES: Record<UsageLimitProvider, string> = {
  claude: 'claude',
  codex: 'codex',
  antigravity: 'antigravity',
  cursor: 'cursor',
  opencode: 'opencode',
  minimax: 'minimax',
  deepseek: 'deepseek',
  openrouter: 'openrouter',
  moonshot: 'moonshot',
  kilo: 'kilo',
}

const ACCEPTS_KEY: ReadonlySet<UsageLimitProvider> = new Set([
  'cursor',
  'opencode',
  'minimax',
  'deepseek',
  'openrouter',
  'moonshot',
  'kilo',
])

// ---------- small parsing helpers ----------

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const numberOf = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}
const clampPercent = (value: number) => Math.max(0, Math.min(100, value))
/** A timestamp as ISO: unix seconds, unix ms or a date string. */
function isoOf(value: unknown): string | undefined {
  const n = numberOf(value)
  if (n !== undefined && typeof value !== 'string') {
    const ms = n < 1e12 ? n * 1000 : n
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const at = Date.parse(value)
    if (!Number.isNaN(at)) return new Date(at).toISOString()
    if (n !== undefined) return isoOf(n)
  }
  return undefined
}
function first(item: Json, keys: readonly string[]): unknown {
  for (const key of keys) if (item[key] !== undefined && item[key] !== null) return item[key]
  return undefined
}

/** The label a window of this length goes by. */
function windowLabel(seconds: number | undefined, fallback: string): string {
  if (seconds === undefined) return fallback
  const hours = seconds / 3600
  if (Math.abs(hours - 5) < 0.5) return '5-hour'
  if (Math.abs(hours - 24) < 1) return 'Day'
  if (Math.abs(hours - 168) < 2) return 'Week'
  if (hours >= 24 * 27 && hours <= 24 * 32) return 'Month'
  return hours < 48 ? `${Math.round(hours)}-hour` : `${Math.round(hours / 24)}-day`
}
const windowId = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-')

/** The kind a window of this length is; undefined when its length is unknown. */
function windowKind(seconds: number | undefined): UsageWindowKind | undefined {
  if (seconds === undefined || !(seconds > 0)) return undefined
  const hours = seconds / 3600
  if (hours <= 12) return 'session'
  if (Math.abs(hours - 168) < 2) return 'weekly'
  if (hours >= 24 * 27 && hours <= 24 * 32) return 'monthly'
  return 'other'
}

const FIVE_HOURS = 5 * 3600
const WEEK = 7 * 24 * 3600

function decodeJwt(token: string): Json | undefined {
  const part = token.split('.')[1]
  if (!part) return undefined
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readJsonFile(path: string): Json | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function readAuthFileKeys(path: string, names: readonly string[]): string[] {
  const auth = readJsonFile(path)
  if (!auth) return []
  const found: string[] = []
  for (const name of names) {
    const entry = auth[name]
    if (isObject(entry)) {
      const key = first(entry, ['key', 'apiKey', 'api_key', 'token'])
      if (typeof key === 'string' && key.trim()) found.push(key.trim())
    } else if (typeof entry === 'string' && entry.trim()) {
      found.push(entry.trim())
    }
  }
  return found
}

// ---------- provider response parsers (pure, tested on fixtures) ----------

/** api.anthropic.com/api/oauth/usage: `utilization` is a percent (0–100). */
export function parseClaudeUsage(body: unknown): UsageLimitWindow[] {
  if (!isObject(body)) return []
  // Claude's windows have fixed lengths; the Opus and Sonnet weeks meter that family alone.
  const lanes: readonly [string, string, string, number, string?][] = [
    ['five_hour', '5h', '5-hour', FIVE_HOURS],
    ['seven_day', 'week', 'Week', WEEK],
    ['seven_day_opus', 'week-opus', 'Opus week', WEEK, 'opus'],
    ['seven_day_sonnet', 'week-sonnet', 'Sonnet week', WEEK, 'sonnet'],
  ]
  const windows: UsageLimitWindow[] = []
  for (const [key, id, label, seconds, modelFamily] of lanes) {
    const lane = body[key]
    if (!isObject(lane)) continue
    const used = numberOf(lane.utilization)
    if (used === undefined) continue
    const resetsAt = isoOf(lane.resets_at)
    windows.push({
      id,
      label,
      usedPercent: clampPercent(used),
      ...(resetsAt ? { resetsAt } : {}),
      kind: windowKind(seconds)!,
      windowSeconds: seconds,
      ...(modelFamily ? { modelFamily } : {}),
    })
  }
  return windows
}

function codexWindow(
  lane: unknown,
  fallback: string,
  now: number,
  keys: { seconds: readonly string[]; minutes: readonly string[] }
): UsageLimitWindow | undefined {
  if (!isObject(lane)) return undefined
  const used = numberOf(first(lane, ['used_percent', 'usedPercent']))
  if (used === undefined) return undefined
  const minutes = numberOf(first(lane, keys.minutes))
  const seconds = numberOf(first(lane, keys.seconds)) ?? (minutes ? minutes * 60 : undefined)
  const label = windowLabel(seconds, fallback)
  const after = numberOf(first(lane, ['reset_after_seconds', 'resets_in_seconds']))
  const resetsAt =
    isoOf(first(lane, ['reset_at', 'resets_at'])) ??
    (after !== undefined ? new Date(now + after * 1000).toISOString() : undefined)
  const kind = windowKind(seconds)
  return {
    id: windowId(label),
    label,
    usedPercent: clampPercent(used),
    ...(resetsAt ? { resetsAt } : {}),
    ...(kind && seconds !== undefined ? { kind, windowSeconds: Math.round(seconds) } : {}),
  }
}

/** chatgpt.com/backend-api/wham/usage. */
export function parseCodexUsage(body: unknown, now: number): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const limits = isObject(body.rate_limit) ? body.rate_limit : {}
  const keys = {
    seconds: ['limit_window_seconds'],
    minutes: ['window_minutes'],
  }
  const windows = [
    codexWindow(limits.primary_window, '5-hour', now, keys),
    codexWindow(limits.secondary_window, 'Week', now, keys),
  ].filter((window): window is UsageLimitWindow => window !== undefined)
  const plan = typeof body.plan_type === 'string' ? planName(body.plan_type) : undefined
  return { state: 'ok', ...(plan ? { plan } : {}), windows }
}

/** A Codex session log's `token_count` event (`payload.rate_limits`). */
export function parseCodexRateLimits(limits: unknown, now: number): UsageLimitWindow[] {
  if (!isObject(limits)) return []
  // Codex also logs separately metered limits (one model's own); a missing id is the plan's.
  if (typeof limits.limit_id === 'string' && limits.limit_id !== 'codex') return []
  const keys = { seconds: ['window_seconds'], minutes: ['window_minutes'] }
  return [
    codexWindow(limits.primary, '5-hour', now, keys),
    codexWindow(limits.secondary, 'Week', now, keys),
  ].filter((window): window is UsageLimitWindow => window !== undefined)
}

/** cursor.com/api/usage-summary: the included plan's share of the billing cycle. */
export function parseCursorUsage(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const plan = typeof body.membershipType === 'string' ? planName(body.membershipType) : undefined
  const individual = isObject(body.individualUsage) ? body.individualUsage : {}
  const included = isObject(individual.plan) ? individual.plan : undefined
  const resetsAt = isoOf(body.billingCycleEnd)
  let used: number | undefined
  if (included) {
    used = numberOf(included.totalPercentUsed)
    const spent = numberOf(included.used)
    const limit = numberOf(included.limit)
    if (used === undefined && spent !== undefined && limit !== undefined && limit > 0)
      used = (spent / limit) * 100
  }
  if (body.isUnlimited === true && used === undefined) used = 0
  const windows: UsageLimitWindow[] =
    used === undefined
      ? []
      : [
          {
            id: 'month',
            label: 'Month',
            usedPercent: clampPercent(used),
            ...(resetsAt ? { resetsAt } : {}),
          },
        ]
  return { state: 'ok', ...(plan ? { plan } : {}), windows }
}

/** opencode.ai/zen/go/v1/usage: rolling (5-hour), weekly and monthly windows. */
export function parseOpenCodeUsage(body: unknown, now: number): UsageLimitWindow[] {
  if (!isObject(body)) return []
  const usage = isObject(body.usage) ? body.usage : body
  const lanes: readonly [string[], string, string][] = [
    [['rolling', 'rollingUsage', 'fiveHour'], '5h', '5-hour'],
    [['weekly', 'weeklyUsage', 'week'], 'week', 'Week'],
    [['monthly', 'monthlyUsage', 'month'], 'month', 'Month'],
  ]
  const windows: UsageLimitWindow[] = []
  for (const [keys, id, label] of lanes) {
    const lane = first(usage, keys)
    if (!isObject(lane)) continue
    let used = numberOf(first(lane, ['percent', 'usagePercent', 'usedPercent', 'used_percent']))
    if (used === undefined) {
      const spent = numberOf(first(lane, ['used', 'usedMicroCents', 'usage', 'consumed']))
      const limit = numberOf(first(lane, ['limit', 'limitMicroCents', 'total', 'quota', 'max']))
      if (spent !== undefined && limit !== undefined && limit > 0) used = (spent / limit) * 100
    }
    if (used === undefined) continue
    const inSeconds = numberOf(first(lane, ['resetInSec', 'resetIn', 'reset_in_seconds']))
    const resetsAt =
      isoOf(first(lane, ['resetAt', 'resetsAt', 'reset_at'])) ??
      (inSeconds !== undefined ? new Date(now + inSeconds * 1000).toISOString() : undefined)
    windows.push({
      id,
      label,
      usedPercent: clampPercent(used),
      ...(resetsAt ? { resetsAt } : {}),
    })
  }
  return windows
}

function antigravityGroupPrefix(name: string): string {
  const trimmed = name.trim()
  // Antigravity's own models: their limits are the account's, named as every other provider's.
  if (/^gemini\b/i.test(trimmed)) return ''
  if (/claude.*gpt|gpt.*claude/i.test(trimmed)) return 'Claude/GPT'
  return trimmed.replace(/\s+models$/i, '')
}

function antigravityWindowName(win: unknown, fallback: unknown): string {
  if (win === '5h') return '5-hour'
  if (win === 'weekly') return 'Week'
  if (typeof win === 'string' && win.trim()) return win.trim()
  if (typeof fallback === 'string' && fallback.trim()) return fallback.trim()
  return 'Limit'
}

function antigravityBucketRank(bucket: Json): number {
  if (bucket.window === '5h') return 0
  if (bucket.window === 'weekly') return 1
  return 2
}

/**
 * `agy usage --json`: official Antigravity CLI quota output (`command.data.groups[].buckets[]`).
 * Each bucket carries `remaining_fraction` (0–1), `window` (`5h` / `weekly`), and optional
 * `reset_time` (ISO).
 */
export function parseAntigravityUsage(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const status = typeof body.status === 'string' ? body.status.toUpperCase() : undefined
  if (status !== undefined && status !== 'SUCCESS') {
    const detail =
      typeof body.error === 'string'
        ? body.error
        : typeof body.response === 'string'
          ? body.response
          : ''
    if (/unauth|sign(?:ed)?[\s-]?in|log(?:ged)?[\s-]?in|credential|expired|token/i.test(detail))
      return { state: 'expired', message: 'Sign in to Antigravity', windows: [] }
    return {
      state: 'error',
      message: detail.trim() || 'Could not read Antigravity usage',
      windows: [],
    }
  }
  const command = isObject(body.command) ? body.command : undefined
  const data = command && isObject(command.data) ? command.data : undefined
  const groups = data && Array.isArray(data.groups) ? data.groups : undefined
  if (!groups) return { state: 'error', message: 'Unexpected Antigravity usage reply', windows: [] }

  const windows: UsageLimitWindow[] = []
  for (const group of groups) {
    if (!isObject(group) || !Array.isArray(group.buckets)) continue
    const prefix = typeof group.name === 'string' ? antigravityGroupPrefix(group.name) : ''
    const ordered = group.buckets
      .filter(isObject)
      .toSorted((left, right) => antigravityBucketRank(left) - antigravityBucketRank(right))
    for (const bucket of ordered) {
      const remaining = numberOf(bucket.remaining_fraction)
      if (remaining === undefined) continue
      const usedPercent = clampPercent(Math.round((1 - remaining) * 1000) / 10)
      const winLabel = antigravityWindowName(bucket.window, bucket.name)
      const label = prefix ? `${prefix} ${winLabel}` : winLabel
      const id =
        typeof bucket.id === 'string' && bucket.id.trim() ? bucket.id.trim() : windowId(label)
      const resetsAt = isoOf(bucket.reset_time)
      windows.push({
        id,
        label,
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
        // The other makers' models are metered apart from Antigravity's own.
        ...(prefix ? { modelFamily: prefix.toLowerCase() } : {}),
      })
    }
  }
  if (windows.length === 0)
    return { state: 'error', message: 'Antigravity returned no usage windows', windows: [] }
  return { state: 'ok', windows }
}

/**
 * https://api.minimax.io/backend/account/token_plan/remains_percent, as documented at
 * platform.minimax.io/docs/m-plan/usage-rules: `model_remains[0]` holds the 5-hour and weekly
 * windows, percents as `"8%"` and times in milliseconds; a refused key is a 200 with its code.
 */
export function parseMiniMaxUsage(body: unknown, now: number): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  if (isObject(body.base_resp) && numberOf(body.base_resp.status_code) === 1016)
    return { state: 'expired', message: 'MiniMax no longer accepts this key', windows: [] }
  const pool = Array.isArray(body.model_remains) ? body.model_remains.find(isObject) : undefined
  if (pool) {
    const lane = (id: string, label: string, key: string, end: string, left: string) => {
      const percent = (value: unknown) =>
        numberOf(typeof value === 'string' ? value.replace('%', '') : value)
      const used = percent(pool[`current_${key}_used_percent`])
      // Status 3: this plan has no such limit.
      if (used === undefined || numberOf(pool[`current_${key}_status`]) === 3) return []
      const total = percent(pool[`current_${key}_total_percent`]) || 100
      const remaining = numberOf(pool[left])
      const resetsAt =
        isoOf(pool[end]) ??
        (remaining !== undefined ? new Date(now + remaining).toISOString() : undefined)
      return [
        {
          id,
          label,
          usedPercent: clampPercent((used / total) * 100),
          ...(resetsAt ? { resetsAt } : {}),
        },
      ]
    }
    return {
      state: 'ok',
      plan: 'Token Plan',
      windows: [
        ...lane('5h', '5-hour', 'interval', 'end_time', 'remains_time'),
        ...lane('week', 'Week', 'weekly', 'weekly_end_time', 'weekly_remains_time'),
      ],
    }
  }
  const data = isObject(body.data) ? body.data : body
  const remains = numberOf(
    first(data, ['remains_percent', 'remaining_percent', 'remain_percent', 'remains'])
  )
  if (remains === undefined)
    return { state: 'error', message: 'No MiniMax token plan on this key', windows: [] }
  const usedPercent = clampPercent(Math.round((100 - remains) * 10) / 10)
  const resetAfter = numberOf(data.reset_in_seconds)
  const resetsAt =
    isoOf(first(data, ['reset_time', 'resets_at', 'end_time'])) ??
    (resetAfter !== undefined ? new Date(now + resetAfter * 1000).toISOString() : undefined)
  return {
    state: 'ok',
    plan: 'Token Plan',
    windows: [
      {
        id: 'window',
        label: 'Window',
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
      },
    ],
  }
}

/** https://api.deepseek.com/user/balance */
export function parseDeepSeekBalance(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const infos = Array.isArray(body.balance_infos) ? body.balance_infos.filter(isObject) : []
  const usd = infos.find((entry) => entry.currency === 'USD')
  const funded = (entry: Json | undefined) => (numberOf(entry?.total_balance) ?? 0) > 0
  // Dollars first, unless they are empty and another currency still holds money.
  const picked = funded(usd) ? usd : (infos.find(funded) ?? usd ?? infos[0])
  if (!picked) return { state: 'error', message: 'DeepSeek returned no balance', windows: [] }
  const total = numberOf(picked.total_balance)
  const currency = typeof picked.currency === 'string' && picked.currency ? picked.currency : 'USD'
  if (total === undefined)
    return { state: 'error', message: 'DeepSeek returned no balance', windows: [] }
  return {
    state: 'ok',
    windows: [],
    balance: { remaining: Math.max(0, total), currency },
  }
}

/** https://openrouter.ai/api/v1/key — key-scoped limit & usage. */
export function parseOpenRouterKey(body: unknown): Reading | undefined {
  if (!isObject(body)) return undefined
  const data = isObject(body.data) ? body.data : body
  const limit = numberOf(data.limit)
  const remaining = numberOf(data.limit_remaining)
  const spent = numberOf(data.usage)
  if (limit === undefined || limit <= 0 || remaining === undefined) return undefined
  const usedPercent = clampPercent(Math.round(((limit - remaining) / limit) * 1000) / 10)
  const resetsAt = isoOf(data.limit_reset)
  return {
    state: 'ok',
    windows: [
      {
        id: 'limit',
        label: 'Limit',
        usedPercent,
        ...(resetsAt ? { resetsAt } : {}),
      },
    ],
    balance: {
      remaining: Math.max(0, remaining),
      currency: 'USD',
      limit,
      ...(spent !== undefined ? { spent: Math.max(0, spent) } : {}),
    },
  }
}

/** https://openrouter.ai/api/v1/credits — account credit pool. */
export function parseOpenRouterCredits(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const data = isObject(body.data) ? body.data : body
  const total = numberOf(data.total_credits)
  const spent = numberOf(data.total_usage)
  if (total === undefined || spent === undefined)
    return { state: 'error', message: 'OpenRouter returned no credit balance', windows: [] }
  const remaining = Math.max(0, total - spent)
  const usedPercent = total > 0 ? clampPercent(Math.round((spent / total) * 1000) / 10) : 0
  return {
    state: 'ok',
    windows: total > 0 ? [{ id: 'credits', label: 'Credits', usedPercent }] : [],
    balance: {
      remaining,
      currency: 'USD',
      ...(total > 0 ? { limit: total } : {}),
      spent: Math.max(0, spent),
    },
  }
}

/** https://api.moonshot.ai/v1/users/me/balance */
export function parseMoonshotBalance(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const data = isObject(body.data) ? body.data : body
  const available = numberOf(first(data, ['available_balance', 'cash_balance']))
  if (available === undefined)
    return { state: 'error', message: 'Moonshot returned no balance', windows: [] }
  return {
    state: 'ok',
    windows: [],
    balance: { remaining: Math.max(0, available), currency: 'USD' },
  }
}

/** https://api.kilo.ai/api/profile/balance */
export function parseKiloBalance(body: unknown): Reading {
  if (!isObject(body)) return { state: 'error', message: 'Unexpected reply', windows: [] }
  const data = isObject(body.data) ? body.data : body
  const remaining = numberOf(first(data, ['balance', 'credits', 'remaining']))
  if (remaining === undefined)
    return { state: 'error', message: 'Kilo returned no balance', windows: [] }
  const currency = typeof data.currency === 'string' && data.currency ? data.currency : 'USD'
  return {
    state: 'ok',
    windows: [],
    balance: { remaining: Math.max(0, remaining), currency },
  }
}

function planName(value: string): string | undefined {
  const trimmed = value.trim()
  if (!trimmed || trimmed === 'free_trial') return trimmed ? 'Trial' : undefined
  return trimmed
    .split(/[_\s-]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

/**
 * Claude's plan as Anthropic names it: "Pro", "Max 5x", "Max 20x", "Team", "Enterprise". Claude
 * Code keeps the tier beside its sign-in (`subscriptionType`, `rateLimitTier`), and the account
 * profile carries the same names (`organization_type`, `rate_limit_tier`).
 */
export function claudePlanName(subscription: unknown, rateLimitTier: unknown): string | undefined {
  const tier = typeof rateLimitTier === 'string' ? rateLimitTier : ''
  const multiple = tier.match(/max_(\d+)x/)
  if (multiple) return `Max ${multiple[1]}x`
  const kind = typeof subscription === 'string' ? subscription.replace(/^claude_/, '') : ''
  if (kind) return planName(kind)
  return /max/.test(tier) ? 'Max' : /pro/.test(tier) ? 'Pro' : undefined
}

// ---------- the host ----------

type Stored = {
  connected?: Partial<Record<UsageLimitProvider, boolean>>
  /** The Connect choice per isolated account (a macOS Keychain read waits for one). */
  profiles?: Record<string, boolean>
}

type Good = { reading: Reading; fetchedAt: number }
/** The newest rate limits a Codex session log recorded, and when that line was written. */
type LoggedLimits = { windows: UsageLimitWindow[]; at: number }
type Cached = {
  reading: Reading
  fetchedAt: number
  /** Failed reads in a row (`error` only), for the retry backoff. */
  failures?: number
  /** The last `ok` reading, while the latest is not. */
  good?: Good
  /** The verified account the figures belong to, where the provider's ids say. */
  accountKey?: string
  /** When this account was first seen in place of another: older session logs are not its own. */
  accountSince?: number
}

/** Whether a kept reading may stand for the account signed in now; an unknown id proves nothing. */
const sameAccount = (entry: Readonly<Cached>, accountKey: string | undefined) =>
  entry.accountKey === undefined || accountKey === undefined || entry.accountKey === accountKey

/** When a reading is due again: soon after a success, backing off while a provider keeps failing. */
function nextReadAt(entry: Readonly<Cached>): number {
  const failures = entry.reading.state === 'error' ? (entry.failures ?? 1) : 0
  const wait = failures > 0 ? Math.min(CACHE_MS * 2 ** (failures - 1), MAX_RETRY_MS) : CACHE_MS
  return entry.fetchedAt + wait
}

/** The reading that comes after `previous`: keeps the last good one and counts failures. */
function nextCached(previous: Readonly<Cached> | undefined, reading: Reading, at: number): Cached {
  const good: Good | undefined =
    previous?.reading.state === 'ok'
      ? { reading: previous.reading, fetchedAt: readingTime(previous.reading, previous.fetchedAt) }
      : previous?.good
  // The newest live answer (not a session log's), which a log line older than it never replaces.
  const live: Good | undefined =
    previous?.reading.state === 'ok' && previous.reading.observedAt === undefined
      ? { reading: previous.reading, fetchedAt: previous.fetchedAt }
      : previous?.good?.reading.observedAt === undefined
        ? previous?.good
        : undefined
  if (reading.state !== 'ok')
    return {
      reading,
      fetchedAt: at,
      ...(reading.state === 'error' ? { failures: (previous?.failures ?? 0) + 1 } : {}),
      ...(good ? { good } : {}),
    }
  if (reading.observedAt === undefined) return { reading, fetchedAt: at }
  // An old log line (a week at 99% from before a reset, say) must not stand in for a newer live
  // answer: keep showing that answer, with its age, and why the live read failed.
  if (live && live.fetchedAt >= reading.observedAt) {
    const failed = reading.liveFailure?.state ?? 'error'
    const state = failed === 'ok' ? 'error' : failed
    return {
      reading: {
        state,
        ...(reading.liveFailure?.message ? { message: reading.liveFailure.message } : {}),
        windows: [],
      },
      fetchedAt: at,
      ...(state === 'error' ? { failures: (previous?.failures ?? 0) + 1 } : {}),
      good: live,
    }
  }
  return { reading, fetchedAt: at, ...(live ? { good: live } : {}) }
}

/** When a reading's figures were true: its log line's time, else when it was read. */
const readingTime = (reading: Reading, fetchedAt: number) =>
  reading.observedAt !== undefined ? Math.min(reading.observedAt, fetchedAt) : fetchedAt

const isReading = (value: unknown): value is Reading =>
  isObject(value) && typeof value.state === 'string' && Array.isArray(value.windows)

function defaultSqliteItem(path: string, key: string): string | undefined {
  try {
    // bun:sqlite exists in the shell's Bun; required lazily so this module loads in plain tests.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Database } = require('bun:sqlite') as typeof import('bun:sqlite')
    const db = new Database(path, { readonly: true })
    try {
      const row = db.query('SELECT value FROM ItemTable WHERE key = ?').get(key) as
        | { value?: unknown }
        | undefined
      const value = row?.value
      if (typeof value === 'string') return value
      if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
      return undefined
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

async function securityRun(args: readonly string[]): Promise<{ code: number; out: string }> {
  try {
    const proc = Bun.spawn(['/usr/bin/security', ...args], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      timeout: 120_000,
    })
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    return { code, out }
  } catch {
    return { code: -1, out: '' }
  }
}

export const defaultKeychainHas = async (service: string) =>
  (await securityRun(['find-generic-password', '-s', service])).code === 0
const defaultKeychainRead = async (service: string) => {
  const run = await securityRun(['find-generic-password', '-w', '-s', service])
  const secret = run.out.trim()
  return run.code === 0 && secret ? secret : null
}

const defaultFetch: UsageLimitsFetch = async (url, init) => {
  const response = await fetch(url, {
    headers: init.headers,
    signal: init.signal,
    ...(init.redirect ? { redirect: init.redirect } : {}),
  })
  return {
    status: response.status,
    json: () => response.json() as Promise<unknown>,
  }
}

const writeFile = (path: string, value: unknown) => {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  } catch {
    // A cache that cannot be written is re-read next time.
  }
}

const failure = (status: number, signIn: string): Reading =>
  status === 401 || status === 403
    ? { state: 'expired', message: signIn, windows: [] }
    : { state: 'error', message: `The provider answered ${status}`, windows: [] }

const newest = (dir: string): string[] => {
  try {
    return readdirSync(dir).toSorted().toReversed()
  } catch {
    return []
  }
}

const mtime = (path: string) => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return 0
  }
}

const pick = (reading: Reading) => (reading.plan ? { plan: reading.plan } : {})

function defaultFindCli(provider: RenewableProvider): string | undefined {
  const spec = harnessFamilySpec(RENEWABLE[provider])
  if (!spec) return undefined
  const found = resolveExecutable({ spec, env: process.env, probe: defaultPathProbe() })
  return found.found ? found.identity : undefined
}

const SIGN_IN_CREDENTIAL_ENV = [
  ...accountCredentialEnv('claude-code'),
  ...accountCredentialEnv('codex'),
]

async function defaultRunCli(
  argv: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<number> {
  return runProviderCli(argv, {}, timeoutMs, signal)
}

/**
 * Runs a provider's own CLI with a fixed argv (its sign-in or sign-out), with `extra` (a profile's
 * config home) on top of this process's environment, minus every other credential, so the tool uses
 * its own subscription sign-in.
 */
export async function runProviderCli(
  argv: readonly string[],
  extra: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<number> {
  const [program] = argv
  if (!program) return -1
  const env = { ...withoutEnv(process.env, SIGN_IN_CREDENTIAL_ENV), ...extra }
  try {
    const proc = Bun.spawn([...argv], {
      cwd: homedir(),
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: timeoutMs,
      ...(signal ? { signal } : {}),
      // A GUI launch has no shell PATH: the tool's own folder carries its runtime.
      env: withTelemetryOptOut(withPath(env, joinPathList([dirname(program), envPath(env)]))),
    })
    return await proc.exited
  } catch {
    return -1
  }
}

/** How long a tool's output may still arrive once the tool itself has ended. */
const OUTPUT_GRACE_MS = 500

/**
 * A stream's text, read until it closes or `ended` is over. A helper the tool left running inherits
 * the stream and may hold it open for hours.
 */
async function textUntil(
  stream: ReadableStream<Uint8Array>,
  ended: Promise<unknown>
): Promise<string> {
  const reader = stream.getReader()
  void ended.then(() => reader.cancel().catch(() => undefined))
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks).toString('utf8')
    chunks.push(value)
  }
}

async function defaultRunCliOutput(
  argv: readonly string[],
  timeoutMs: number
): Promise<Readonly<{ code: number; stdout: string; stderr: string }>> {
  const [program] = argv
  if (!program) return { code: -1, stdout: '', stderr: '' }
  try {
    const proc = Bun.spawn([...argv], {
      cwd: homedir(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      env: withTelemetryOptOut(
        withPath(process.env, joinPathList([dirname(program), envPath(process.env)]))
      ),
    })
    const ended = proc.exited.then(() => Bun.sleep(OUTPUT_GRACE_MS))
    const [stdout, stderr, code] = await Promise.all([
      textUntil(proc.stdout, ended),
      textUntil(proc.stderr, ended),
      proc.exited,
    ])
    return { code, stdout, stderr }
  } catch {
    return { code: -1, stdout: '', stderr: '' }
  }
}

export function createUsageLimitsHost(input: UsageLimitsInput): UsageLimitsHost {
  const home = input.home ?? homedir()
  const platform = input.platform ?? process.platform
  const env = input.env ?? process.env
  const now = input.now ?? Date.now
  const http = input.fetch ?? defaultFetch
  const keychainHas = input.keychainHas ?? defaultKeychainHas
  const keychainRead = input.keychainRead ?? defaultKeychainRead
  const sqliteItem = input.sqliteItem ?? defaultSqliteItem
  const findCli = input.findCli ?? defaultFindCli
  const runCli = input.runCli ?? defaultRunCli
  const runCliOutput = input.runCliOutput ?? defaultRunCliOutput
  const hostSignIns = input.hostSignIns ?? true
  const statePath = join(input.stateDir, 'limits.json')
  const cachePath = join(input.stateDir, 'limits-cache.json')
  const cache = new Map<UsageLimitProvider, Cached>()
  const inFlight = new Map<UsageLimitProvider, Promise<Cached>>()
  /** `accountSince` by provider or isolated account, for a sign-in that replaced another. */
  const accountSince = new Map<string, number>()

  // Last results from disk, so Home draws before the first network round trip.
  {
    const stored = readJsonFile(cachePath)
    for (const provider of USAGE_LIMIT_PROVIDERS) {
      const entry = stored?.[provider]
      if (!isObject(entry) || !isReading(entry.reading)) continue
      const fetchedAt = numberOf(entry.fetchedAt)
      if (fetchedAt === undefined) continue
      const failures = numberOf(entry.failures)
      const good =
        isObject(entry.good) && isReading(entry.good.reading)
          ? { reading: entry.good.reading, fetchedAt: numberOf(entry.good.fetchedAt) }
          : undefined
      cache.set(provider, {
        reading: entry.reading,
        fetchedAt,
        ...(failures ? { failures } : {}),
        ...(good?.fetchedAt !== undefined ? { good: { ...good, fetchedAt: good.fetchedAt } } : {}),
        ...(typeof entry.accountKey === 'string' ? { accountKey: entry.accountKey } : {}),
      })
      const since = numberOf(entry.accountSince)
      if (since !== undefined) accountSince.set(provider, since)
    }
  }

  const readStored = (): Stored => (readJsonFile(statePath) as Stored | undefined) ?? {}
  /** Saves a choice beside the others; throws when they cannot be read or the save fails. */
  const updateStored = (change: (stored: Stored) => Stored) => {
    const stored = (readJsonStateForUpdate(statePath) as Stored | undefined) ?? {}
    writeFileDurably(statePath, `${JSON.stringify(change(stored))}\n`)
  }
  const persistCache = () =>
    writeFile(
      cachePath,
      Object.fromEntries([...cache].map(([provider, entry]) => [provider, entry]))
    )

  const storedKey = (provider: UsageLimitProvider): string | undefined => {
    try {
      return input.keys?.get(provider)
    } catch {
      return undefined
    }
  }

  // ----- where each sign-in lives -----

  const claudeFile = () => join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), '.credentials.json')
  const codexAuth = () => join(env.CODEX_HOME ?? join(home, '.codex'), 'auth.json')
  const codexSessions = () => join(env.CODEX_HOME ?? join(home, '.codex'), 'sessions')
  const cursorDb = () =>
    platform === 'darwin'
      ? join(
          home,
          'Library',
          'Application Support',
          'Cursor',
          'User',
          'globalStorage',
          'state.vscdb'
        )
      : platform === 'win32'
        ? join(
            env.APPDATA ?? join(home, 'AppData', 'Roaming'),
            'Cursor',
            'User',
            'globalStorage',
            'state.vscdb'
          )
        : join(
            env.XDG_CONFIG_HOME ?? join(home, '.config'),
            'Cursor',
            'User',
            'globalStorage',
            'state.vscdb'
          )
  const openCodeAuth = () =>
    join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode', 'auth.json')
  const piAuth = () => join(home, '.pi', 'agent', 'auth.json')
  const kiloAuth = () =>
    join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'kilo', 'auth.json')

  type ApiKeySources = Readonly<{
    envVars: readonly string[]
    authNames: readonly string[]
    extraAuthPaths?: () => readonly string[]
  }>

  const providerKeySources = {
    minimax: { envVars: ['MINIMAX_API_KEY'], authNames: ['minimax'] },
    deepseek: { envVars: ['DEEPSEEK_API_KEY'], authNames: ['deepseek'] },
    openrouter: { envVars: ['OPENROUTER_API_KEY'], authNames: ['openrouter'] },
    moonshot: {
      envVars: ['MOONSHOT_API_KEY'],
      authNames: ['moonshotai', 'kimi-coding', 'moonshot'],
    },
    kilo: {
      envVars: ['KILO_API_KEY', 'KILOCODE_API_KEY'],
      authNames: ['kilo', 'kilocode'],
      extraAuthPaths: () => [kiloAuth()],
    },
  } satisfies Record<string, ApiKeySources>

  const openCodeKeyEnv = ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY', 'OPENCODE_ZEN_API_KEY']
  const providerAuthPaths = (options: ApiKeySources) => [
    piAuth(),
    openCodeAuth(),
    ...(options.extraAuthPaths?.() ?? []),
  ]

  // Before Connect only check that a source exists. Do not read inherited secret values or files.
  function hasPossibleKey(
    provider: UsageLimitProvider,
    envVars: readonly string[],
    paths: readonly string[]
  ): boolean {
    return (
      storedKey(provider) !== undefined ||
      envVars.some((name) => Object.hasOwn(env, name)) ||
      paths.some((path) => existsSync(path))
    )
  }

  /** Reads provider-specific values only in the connected path. */
  function providerApiKeys(provider: keyof typeof providerKeySources): string[] {
    const options: ApiKeySources = providerKeySources[provider]
    const keys: string[] = []
    const add = (value: unknown) => {
      const key = typeof value === 'string' ? value.trim() : ''
      if (key && !keys.includes(key)) keys.push(key)
    }
    add(storedKey(provider))
    if (!hostSignIns) return keys
    for (const name of options.envVars) add(env[name])
    for (const path of providerAuthPaths(options)) {
      for (const key of readAuthFileKeys(path, options.authNames)) add(key)
    }
    return keys
  }

  const usesKeychain = () => platform === 'darwin' && !existsSync(claudeFile())

  async function detected(provider: UsageLimitProvider, connected: boolean): Promise<boolean> {
    // An isolated profile looks only at what was pasted into it: no Keychain item, file or
    // environment key of the real install is even checked for.
    if (!hostSignIns) return storedKey(provider) !== undefined
    switch (provider) {
      case 'claude':
        return usesKeychain() ? keychainHas(CLAUDE_KEYCHAIN) : existsSync(claudeFile())
      case 'codex':
        return existsSync(codexAuth())
      case 'antigravity':
        return findCli('antigravity') !== undefined
      case 'cursor':
        return storedKey('cursor') !== undefined || existsSync(cursorDb())
      case 'opencode':
        return connected
          ? openCodeKey() !== undefined
          : hasPossibleKey(provider, openCodeKeyEnv, [openCodeAuth()])
      case 'minimax':
      case 'deepseek':
      case 'openrouter':
      case 'moonshot':
      case 'kilo': {
        const options = providerKeySources[provider]
        return connected
          ? providerApiKeys(provider).length > 0
          : hasPossibleKey(provider, options.envVars, providerAuthPaths(options))
      }
    }
  }

  /**
   * Every OpenCode key on this machine, in the order tried: a pasted one, the environment, then
   * OpenCode's own login (its Go key before its Zen key). The usage endpoint answers only a key of
   * a workspace with Go, so each is tried until one is accepted.
   */
  function openCodeKeys(): string[] {
    const keys: string[] = []
    const add = (value: unknown) => {
      const key = typeof value === 'string' ? value.trim() : ''
      if (key && !keys.includes(key)) keys.push(key)
    }
    add(storedKey('opencode'))
    if (!hostSignIns) return keys
    for (const name of openCodeKeyEnv) add(env[name])
    const auth = readJsonFile(openCodeAuth())
    for (const name of ['opencode-go', 'opencode']) {
      const entry = auth?.[name]
      if (isObject(entry)) add(entry.key)
    }
    return keys
  }
  const openCodeKey = (): string | undefined => openCodeKeys()[0]

  /**
   * A sign-in read with no click: the token file Codex keeps, and Claude Code's credentials file
   * (Linux and Windows). Reading either prompts nothing and sends it only to its own provider, so
   * Home shows these as soon as they exist (docs/privacy.md). The macOS Keychain item, Cursor's
   * cookie database and an OpenCode key wait for Connect.
   */
  function readsWithoutConsent(provider: UsageLimitProvider): boolean {
    if (!hostSignIns) return false
    if (provider === 'codex') return existsSync(codexAuth())
    if (provider === 'claude') return !usesKeychain() && existsSync(claudeFile())
    return false
  }

  /**
   * The person's own choice when they made one, and it is kept (`<data>/usage/limits.json`, which
   * survives restarts and updates). Otherwise on for a pasted key and for a sign-in that needs no
   * consent, and off for the rest until Connect.
   */
  function isConnected(provider: UsageLimitProvider, stored: Stored): boolean {
    const choice = stored.connected?.[provider]
    if (choice !== undefined) return choice
    return storedKey(provider) !== undefined || readsWithoutConsent(provider)
  }

  // ----- requests -----

  async function getJson(
    url: string,
    headers: Record<string, string>
  ): Promise<{ status: number; body?: unknown }> {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await http(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'ADEA',
          ...headers,
        },
        signal: abort.signal,
        // A sign-in or key goes only to the address named here, never to a redirected one.
        redirect: 'error',
      })
      if (response.status < 200 || response.status >= 300) return { status: response.status }
      return { status: response.status, body: await response.json() }
    } finally {
      clearTimeout(timer)
    }
  }

  async function readClaude(): Promise<Reading> {
    if (!hostSignIns) return { state: 'missing', message: missingText('claude'), windows: [] }
    return readClaudeAt({ file: claudeFile(), keychain: CLAUDE_KEYCHAIN })
  }

  /** Claude Code's sign-in in one config home: its file, else (macOS) its Keychain item. */
  async function readClaudeAt(
    where: Readonly<{ file: string; keychain: string }>
  ): Promise<Reading> {
    const viaKeychain = platform === 'darwin' && !existsSync(where.file)
    const secret = viaKeychain
      ? await keychainRead(where.keychain)
      : existsSync(where.file)
        ? readFileSync(where.file, 'utf8')
        : null
    if (!secret)
      return {
        state: 'missing',
        message: 'Sign in to Claude Code',
        windows: [],
      }
    let oauth: Json | undefined
    try {
      const parsed: unknown = JSON.parse(secret)
      oauth = isObject(parsed) && isObject(parsed.claudeAiOauth) ? parsed.claudeAiOauth : undefined
    } catch {
      oauth = undefined
    }
    const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken : undefined
    if (!token)
      return {
        state: 'missing',
        message: 'Sign in to Claude Code',
        windows: [],
      }
    let plan = claudePlanName(oauth?.subscriptionType, oauth?.rateLimitTier)
    const expires = numberOf(oauth?.expiresAt)
    if (expires !== undefined && expires < now())
      return {
        state: 'expired',
        message: 'Sign-in expired',
        ...(plan ? { plan } : {}),
        windows: [],
      }
    const reply = await getJson('https://api.anthropic.com/api/oauth/usage', {
      Authorization: `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
    })
    if (reply.body === undefined)
      return {
        ...failure(reply.status, 'Sign-in expired'),
        ...(plan ? { plan } : {}),
      }
    // An older sign-in does not record the tier: the account profile names it.
    if (!plan) {
      const profile = await getJson('https://api.anthropic.com/api/oauth/profile', {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      }).catch(() => undefined)
      const body = profile?.body
      const org = isObject(body) && isObject(body.organization) ? body.organization : undefined
      plan = claudePlanName(org?.organization_type, org?.rate_limit_tier)
    }
    return {
      state: 'ok',
      ...(plan ? { plan } : {}),
      windows: parseClaudeUsage(reply.body),
    }
  }

  /** The newest Codex session log that recorded rate limits (the offline fallback). */
  function codexFromLogs(root = codexSessions()): LoggedLimits | undefined {
    let checked = 0
    for (const year of newest(root))
      for (const month of newest(join(root, year)))
        for (const day of newest(join(root, year, month))) {
          const dir = join(root, year, month, day)
          const files = newest(dir)
            .filter((name) => name.endsWith('.jsonl'))
            .map((name) => join(dir, name))
            .toSorted((a, b) => mtime(b) - mtime(a))
          for (const file of files) {
            if (++checked > 12) return undefined
            const found = lastRateLimits(file)
            if (found) return found
          }
        }
    return undefined
  }
  /**
   * The newest rate limits in a Codex rollout file. Read backwards one chunk at a time: the
   * limits sit near the end, and a rollout can be tens of megabytes, which a whole-file read
   * (times up to 12 files per refresh) held in memory as one string and its split lines.
   */
  function lastRateLimits(file: string): LoggedLimits | undefined {
    let fd: number
    try {
      fd = openSync(file, 'r')
    } catch {
      return undefined
    }
    try {
      let end = fstatSync(fd).size
      // The bytes of a line cut by the previous (later) chunk's start, completed by this one.
      let carry = Buffer.alloc(0)
      while (end > 0) {
        const start = Math.max(0, end - CODEX_ROLLOUT_CHUNK_BYTES)
        const chunk = Buffer.alloc(end - start)
        readSync(fd, chunk, 0, chunk.length, start)
        let bytes = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk
        if (start > 0) {
          // The first line may begin in an earlier chunk: keep its bytes for the next read.
          const cut = bytes.indexOf(0x0a)
          if (cut === -1) {
            carry = bytes
            end = start
            continue
          }
          carry = Buffer.from(bytes.subarray(0, cut))
          bytes = bytes.subarray(cut + 1)
        } else {
          carry = Buffer.alloc(0)
        }
        const found = newestRateLimitsIn(bytes.toString('utf8').split('\n'), mtime(file))
        if (found) return found
        end = start
      }
      return undefined
    } catch {
      return undefined
    } finally {
      closeSync(fd)
    }
  }
  function newestRateLimitsIn(
    lines: readonly string[],
    fileTime: number
  ): LoggedLimits | undefined {
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]!
      if (!line.includes('"rate_limits"')) continue
      try {
        const event: unknown = JSON.parse(line)
        const payload = isObject(event) && isObject(event.payload) ? event.payload : undefined
        // The line's own time: a reset given in seconds counts from it, not from now.
        const logged = isObject(event) ? Date.parse(String(event.timestamp)) : Number.NaN
        const at = Number.isFinite(logged) ? Math.min(logged, now()) : Math.min(fileTime, now())
        const windows = parseCodexRateLimits(payload?.rate_limits, at)
        // A window that already reset says nothing about now.
        if (windows.length > 0)
          return {
            at,
            windows: resetPassed(windows, now()),
          }
      } catch {
        // A torn last line while Codex writes: keep looking.
      }
    }
    return undefined
  }

  async function readCodex(): Promise<Reading> {
    if (!hostSignIns) return { state: 'missing', message: missingText('codex'), windows: [] }
    return readCodexAt(codexAuth(), codexSessions(), accountSince.get('codex'))
  }

  /** Codex's ChatGPT sign-in in one `CODEX_HOME`, falling back to that home's session logs. */
  async function readCodexAt(authPath: string, sessionsDir: string, since = 0): Promise<Reading> {
    const auth = readJsonFile(authPath)
    const tokens = isObject(auth?.tokens) ? auth.tokens : undefined
    const token = typeof tokens?.access_token === 'string' ? tokens.access_token : undefined
    const account = typeof tokens?.account_id === 'string' ? tokens.account_id : undefined
    // The newest session log's limits, else why ChatGPT could not be read. Only a refused token
    // reads as expired: a server or network failure is retried and keeps the last good figures.
    const fromLogs = (otherwise: Reading): Reading => {
      const logged = codexFromLogs(sessionsDir)
      // The home keeps the logs of the account that was signed in before.
      return logged && logged.at >= since
        ? {
            state: 'ok',
            message: 'From your last Codex session',
            windows: logged.windows,
            observedAt: logged.at,
            liveFailure: {
              state: otherwise.state,
              ...(otherwise.message ? { message: otherwise.message } : {}),
            },
          }
        : otherwise
    }
    if (!token)
      return fromLogs({ state: 'missing', message: 'Sign in to Codex with ChatGPT', windows: [] })
    try {
      const reply = await getJson('https://chatgpt.com/backend-api/wham/usage', {
        Authorization: `Bearer ${token}`,
        ...(account ? { 'ChatGPT-Account-Id': account } : {}),
      })
      if (reply.body === undefined) return fromLogs(failure(reply.status, 'Sign-in expired'))
      const reading = parseCodexUsage(reply.body, now())
      return reading.windows.length > 0 ? reading : { ...fromLogs(reading), ...pick(reading) }
    } catch {
      return fromLogs({ state: 'error', message: "Couldn't reach ChatGPT", windows: [] })
    }
  }

  async function readCursor(): Promise<Reading> {
    const pasted = storedKey('cursor')
    let cookie: string | undefined
    if (pasted) {
      const value = pasted.replace(/^WorkosCursorSessionToken=/, '').trim()
      cookie = value.includes('%3A%3A') || value.includes('::') ? value : sessionCookie(value)
    } else {
      if (!hostSignIns) return { state: 'missing', message: missingText('cursor'), windows: [] }
      const token = sqliteItem(cursorDb(), 'cursorAuth/accessToken')?.trim()
      if (!token) return { state: 'missing', message: 'Sign in to Cursor', windows: [] }
      if (!token.includes('.'))
        return {
          state: 'error',
          message: 'Paste a cursor.com session cookie',
          windows: [],
        }
      const exp = numberOf(decodeJwt(token)?.exp)
      if (exp !== undefined && exp * 1000 < now())
        return {
          state: 'expired',
          message: 'Open Cursor to renew its sign-in',
          windows: [],
        }
      cookie = sessionCookie(token)
    }
    if (!cookie)
      return {
        state: 'error',
        message: 'Paste a cursor.com session cookie',
        windows: [],
      }
    const reply = await getJson('https://cursor.com/api/usage-summary', {
      Cookie: `WorkosCursorSessionToken=${cookie}`,
    })
    if (reply.body === undefined)
      return failure(
        reply.status,
        pasted ? 'Paste a new cursor.com session cookie' : 'Open Cursor to renew its sign-in'
      )
    return parseCursorUsage(reply.body)
  }

  async function readOpenCode(): Promise<Reading> {
    const keys = openCodeKeys()
    if (keys.length === 0) return { state: 'missing', message: 'Add an OpenCode key', windows: [] }
    const statuses: number[] = []
    for (const key of keys) {
      const reply = await getJson('https://opencode.ai/zen/go/v1/usage', {
        Authorization: `Bearer ${key}`,
      })
      if (reply.body !== undefined)
        return { state: 'ok', windows: parseOpenCodeUsage(reply.body, now()) }
      statuses.push(reply.status)
    }
    // 403 and 404: a valid key of a workspace without Go. 401: no key here is a valid one.
    if (statuses.some((status) => status === 403 || status === 404))
      return { state: 'error', message: 'No OpenCode Go plan on this key', windows: [] }
    if (statuses.every((status) => status === 401))
      return {
        state: 'expired',
        message: 'OpenCode no longer accepts this key. Add a key from opencode.ai/console',
        windows: [],
      }
    return failure(
      statuses.at(-1) ?? 500,
      'OpenCode no longer accepts this key. Add a key from opencode.ai/console'
    )
  }

  async function readAntigravity(): Promise<Reading> {
    if (!hostSignIns) return { state: 'missing', message: 'Not read in this profile', windows: [] }
    const cli = findCli('antigravity')
    if (!cli)
      return { state: 'missing', message: 'Install and sign in to Antigravity', windows: [] }
    const reply = await runCliOutput([cli, 'usage', '--json'], REQUEST_TIMEOUT_MS)
    if (reply.code !== 0) {
      const combined = `${reply.stderr}\n${reply.stdout}`
      if (/unauth|sign(?:ed)?[\s-]?in|log(?:ged)?[\s-]?in|credential|expired|token/i.test(combined))
        return { state: 'expired', message: 'Sign in to Antigravity', windows: [] }
      return { state: 'error', message: 'Could not read Antigravity usage', windows: [] }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(reply.stdout)
    } catch {
      return { state: 'error', message: 'Unexpected Antigravity usage reply', windows: [] }
    }
    return parseAntigravityUsage(parsed)
  }

  const creditEndpoints = {
    minimax: 'https://api.minimax.io/backend/account/token_plan/remains_percent',
    deepseek: 'https://api.deepseek.com/user/balance',
    openrouterKey: 'https://openrouter.ai/api/v1/key',
    openrouterCredits: 'https://openrouter.ai/api/v1/credits',
    moonshot: 'https://api.moonshot.ai/v1/users/me/balance',
    kilo: 'https://api.kilo.ai/api/profile/balance',
  } as const

  function readCredit(endpoint: keyof typeof creditEndpoints, key: string) {
    return getJson(creditEndpoints[endpoint], { Authorization: 'Bearer ' + key })
  }

  async function readMiniMax(): Promise<Reading> {
    const keys = providerApiKeys('minimax')
    if (keys.length === 0)
      return { state: 'missing', message: 'Add a MiniMax API key', windows: [] }
    let lastStatus = 500
    for (const key of keys) {
      const reply = await readCredit('minimax', key)
      const reading = reply.body === undefined ? undefined : parseMiniMaxUsage(reply.body, now())
      // A refused key is a 200 with its code in the body: the next key may still work.
      if (reading && reading.state !== 'expired') return reading
      lastStatus = reading ? 401 : reply.status
    }
    return failure(lastStatus, 'MiniMax no longer accepts this key')
  }

  async function readDeepSeek(): Promise<Reading> {
    const keys = providerApiKeys('deepseek')
    if (keys.length === 0)
      return { state: 'missing', message: 'Add a DeepSeek API key', windows: [] }
    let lastStatus = 500
    for (const key of keys) {
      const reply = await readCredit('deepseek', key)
      if (reply.body !== undefined) return parseDeepSeekBalance(reply.body)
      lastStatus = reply.status
    }
    return failure(lastStatus, 'DeepSeek no longer accepts this key')
  }

  async function readOpenRouter(): Promise<Reading> {
    const keys = providerApiKeys('openrouter')
    if (keys.length === 0)
      return { state: 'missing', message: 'Add an OpenRouter API key', windows: [] }
    let lastStatus = 500
    let accepted = false
    for (const key of keys) {
      const keyReply = await readCredit('openrouterKey', key)
      if (keyReply.body !== undefined) {
        const limited = parseOpenRouterKey(keyReply.body)
        if (limited) return limited
        const creditsReply = await readCredit('openrouterCredits', key)
        if (creditsReply.body !== undefined) return parseOpenRouterCredits(creditsReply.body)
        // The key itself works; only a management key may read the account's credits.
        if (creditsReply.status === 401 || creditsReply.status === 403) accepted = true
        lastStatus = creditsReply.status
        continue
      }
      lastStatus = keyReply.status
    }
    if (accepted)
      return {
        state: 'error',
        message: 'Reading credits needs an OpenRouter management key',
        windows: [],
      }
    return failure(lastStatus, 'OpenRouter no longer accepts this key')
  }

  async function readMoonshot(): Promise<Reading> {
    const keys = providerApiKeys('moonshot')
    if (keys.length === 0)
      return { state: 'missing', message: 'Add a Moonshot API key', windows: [] }
    let lastStatus = 500
    for (const key of keys) {
      const reply = await readCredit('moonshot', key)
      if (reply.body !== undefined) return parseMoonshotBalance(reply.body)
      lastStatus = reply.status
    }
    return failure(lastStatus, 'Moonshot no longer accepts this key')
  }

  async function readKilo(): Promise<Reading> {
    const keys = providerApiKeys('kilo')
    if (keys.length === 0) return { state: 'missing', message: 'Add a Kilo API key', windows: [] }
    let lastStatus = 500
    for (const key of keys) {
      const reply = await readCredit('kilo', key)
      if (reply.body !== undefined) return parseKiloBalance(reply.body)
      lastStatus = reply.status
    }
    return failure(lastStatus, 'Kilo no longer accepts this key')
  }

  const readers: Record<UsageLimitProvider, () => Promise<Reading>> = {
    claude: readClaude,
    codex: readCodex,
    antigravity: readAntigravity,
    cursor: readCursor,
    opencode: readOpenCode,
    minimax: readMiniMax,
    deepseek: readDeepSeek,
    openrouter: readOpenRouter,
    moonshot: readMoonshot,
    kilo: readKilo,
  }

  function fetchProvider(provider: UsageLimitProvider): Promise<Cached> {
    const running = inFlight.get(provider)
    if (running) return running
    const accountKey = signedInKey(provider)
    const job: Promise<Cached> = readers[provider]()
      .catch((error): Reading => ({
        state: 'error',
        message:
          error instanceof Error && error.name === 'AbortError'
            ? 'The provider did not answer in time'
            : "Couldn't reach the provider",
        windows: [],
      }))
      .then((reading) => {
        // The last good windows stay beside a failed read, and a failing provider backs off.
        const cached = cache.get(provider)
        const kept = cached && sameAccount(cached, accountKey) ? cached : undefined
        // While signed out they still belong to the account they were read for.
        const key = accountKey ?? (reading.state === 'ok' ? undefined : kept?.accountKey)
        const entry = {
          ...nextCached(kept, reading, now()),
          ...(key ? { accountKey: key } : {}),
          ...(accountSince.has(provider) ? { accountSince: accountSince.get(provider) } : {}),
        }
        // A read a new key or sign-in replaced is not kept.
        if (inFlight.get(provider) !== job) return entry
        cache.set(provider, entry)
        persistCache()
        return entry
      })
      .finally(() => {
        if (inFlight.get(provider) === job) inFlight.delete(provider)
      })
    inFlight.set(provider, job)
    return job
  }

  async function read(options?: Readonly<{ refresh?: boolean }>) {
    const stored = readStored()
    const own = await Promise.all(
      USAGE_LIMIT_PROVIDERS.map(async (provider): Promise<UsageLimitAccount> => {
        const connected = isConnected(provider, stored)
        const found = await detected(provider, connected)
        const base = {
          provider,
          kind: KINDS[provider],
          family: FAMILIES[provider],
          label: LABELS[provider],
          source: sourceLabel(provider),
          detected: found,
          connected,
          needsConsent:
            stored.connected?.[provider] !== true &&
            storedKey(provider) === undefined &&
            !readsWithoutConsent(provider),
          acceptsKey: ACCEPTS_KEY.has(provider),
          hasKey: storedKey(provider) !== undefined,
        }
        if (!found)
          return {
            ...base,
            state: 'missing',
            ...renewOffer(provider, 'missing'),
            message: missingText(provider),
            windows: [],
          }
        if (!connected) return { ...base, state: 'off', windows: [] }
        const identity = identityFields(provider)
        let entry = cache.get(provider)
        // Signed in to another account since: the old one's figures are not this one's.
        if (entry && !sameAccount(entry, signedInKey(provider))) {
          entry = undefined
          accountSince.set(provider, now())
          cache.delete(provider)
          inFlight.delete(provider)
        }
        if (!entry || now() >= nextReadAt(entry)) {
          const job = fetchProvider(provider)
          // Due but present: answer now and let the next read pick up the new figures.
          if (!entry || options?.refresh) entry = await job
        }
        const { reading } = entry
        // A failed read keeps showing the last good windows, with when they were read.
        const good =
          reading.state !== 'ok' && entry.good && now() - entry.good.fetchedAt < KEEP_GOOD_MS
            ? entry.good
            : undefined
        const plan = reading.plan ?? good?.reading.plan
        const balance = good ? good.reading.balance : reading.balance
        return {
          ...base,
          state: reading.state,
          ...renewOffer(provider, reading.state),
          ...(plan ? { plan } : {}),
          ...(reading.message ? { message: reading.message } : {}),
          windows: resetPassed((good?.reading ?? reading).windows, now()),
          ...(balance ? { balance } : {}),
          fetchedAt: new Date(
            good ? good.fetchedAt : readingTime(reading, entry.fetchedAt)
          ).toISOString(),
          // Figures from a session log are as old as its line: Home says how old.
          ...(good || reading.observedAt !== undefined ? { stale: true } : {}),
          ...basisOf(good?.reading ?? reading),
          ...identity,
        }
      })
    )
    const profiles = await Promise.all(
      (input.profiles?.() ?? []).map((profile) => readProfile(profile, stored, options))
    )
    return markSameAccounts([...own, ...profiles])
  }

  /** The machine's own Claude Code or Codex sign-in's account, from the tool's own files. */
  function systemIdentity(provider: 'claude' | 'codex'): ProviderAccountIdentity {
    if (!hostSignIns) return { state: 'unverified' }
    return provider === 'codex'
      ? codexAccountIdentity(codexAuth())
      : claudeAccountIdentity(
          env.CLAUDE_CONFIG_DIR
            ? join(env.CLAUDE_CONFIG_DIR, '.claude.json')
            : join(home, '.claude.json')
        )
  }
  /** The account a provider's cached figures belong to. Cursor's is only ever kept as a digest. */
  function signedInKey(provider: UsageLimitProvider): string | undefined {
    if (provider !== 'cursor') return identityFields(provider).accountKey
    const pasted = storedKey('cursor')
    const token =
      pasted ?? (hostSignIns ? sqliteItem(cursorDb(), 'cursorAuth/accessToken') : undefined)
    const user = token && cursorUser(token.trim())
    return user
      ? createHash('sha256')
          .update(`adea.provider-account.v1\ncursor\n\n${user}`)
          .digest('hex')
          .slice(0, 32)
      : undefined
  }
  function identityFields(
    provider: UsageLimitProvider
  ): Pick<UsageLimitAccount, 'identity' | 'accountKey'> {
    if (provider !== 'claude' && provider !== 'codex') return {}
    const identity = systemIdentity(provider)
    return identity.state === 'verified'
      ? { identity: 'verified', accountKey: identity.accountKey }
      : { identity: 'unverified' }
  }

  // ----- isolated provider accounts (adea#403) -----

  const profileCache = new Map<string, Cached>()
  const profileInFlight = new Map<string, Promise<Cached>>()

  async function profileDetected(profile: UsageProfileSource): Promise<boolean> {
    if (existsSync(profileFile(profile))) return true
    return (
      profile.family === 'claude-code' &&
      platform === 'darwin' &&
      keychainHas(claudeKeychainService(profile.home)).catch(() => false)
    )
  }
  function fetchProfile(profile: UsageProfileSource, accountKey?: string): Promise<Cached> {
    const running = profileInFlight.get(profile.id)
    if (running) return running
    const reading =
      profile.family === 'codex'
        ? readCodexAt(
            profileFile(profile),
            join(profile.home, 'sessions'),
            accountSince.get(profile.id)
          )
        : readClaudeAt({
            file: profileFile(profile),
            keychain: claudeKeychainService(profile.home),
          })
    const job: Promise<Cached> = reading
      .catch((): Reading => ({
        state: 'error',
        message: "Couldn't reach the provider",
        windows: [],
      }))
      .then((next) => {
        const kept = profileCache.get(profile.id)
        const entry = {
          ...nextCached(kept && sameAccount(kept, accountKey) ? kept : undefined, next, now()),
          ...(accountKey ? { accountKey } : {}),
        }
        if (profileInFlight.get(profile.id) === job) profileCache.set(profile.id, entry)
        return entry
      })
      .finally(() => {
        if (profileInFlight.get(profile.id) === job) profileInFlight.delete(profile.id)
      })
    profileInFlight.set(profile.id, job)
    return job
  }

  async function readProfile(
    profile: UsageProfileSource,
    stored: Stored,
    options?: Readonly<{ refresh?: boolean }>
  ): Promise<UsageLimitAccount> {
    const provider: UsageLimitProvider = profile.family === 'codex' ? 'codex' : 'claude'
    const found = await profileDetected(profile)
    // A file sign-in reads with no click; a macOS Keychain item waits for Connect, as the
    // machine's own does.
    const noConsent = existsSync(profileFile(profile))
    const connected = stored.profiles?.[profile.id] ?? noConsent
    const identity =
      profile.family === 'codex'
        ? codexAccountIdentity(join(profile.home, 'auth.json'))
        : claudeAccountIdentity(join(profile.home, '.claude.json'))
    const base = {
      provider,
      kind: KINDS[provider],
      family: FAMILIES[provider],
      label: LABELS[provider],
      source: `${profile.label} account`,
      detected: found,
      connected,
      needsConsent: stored.profiles?.[profile.id] !== true && !noConsent,
      acceptsKey: false,
      hasKey: false,
      profileId: profile.id,
      profileLabel: profile.label,
      ...(identity.state === 'verified'
        ? { identity: 'verified' as const, accountKey: identity.accountKey }
        : { identity: 'unverified' as const }),
    }
    if (!found)
      return { ...base, state: 'missing', message: 'Signed out: sign in again', windows: [] }
    if (!connected) return { ...base, state: 'off', windows: [] }
    const accountKey = identity.state === 'verified' ? identity.accountKey : undefined
    let entry = profileCache.get(profile.id)
    if (entry && !sameAccount(entry, accountKey)) {
      entry = undefined
      accountSince.set(profile.id, now())
      profileCache.delete(profile.id)
      profileInFlight.delete(profile.id)
    }
    if (!entry || now() >= nextReadAt(entry)) {
      const job = fetchProfile(profile, accountKey)
      if (!entry || options?.refresh) entry = await job
    }
    const { reading } = entry
    const good =
      reading.state !== 'ok' && entry.good && now() - entry.good.fetchedAt < KEEP_GOOD_MS
        ? entry.good
        : undefined
    const plan = reading.plan ?? good?.reading.plan
    return {
      ...base,
      state: reading.state,
      ...(plan ? { plan } : {}),
      ...(reading.message ? { message: reading.message } : {}),
      windows: resetPassed((good?.reading ?? reading).windows, now()),
      fetchedAt: new Date(
        good ? good.fetchedAt : readingTime(reading, entry.fetchedAt)
      ).toISOString(),
      ...(good || reading.observedAt !== undefined ? { stale: true } : {}),
      ...basisOf(good?.reading ?? reading),
    }
  }

  /** The sign-in button a row offers: only for a tool found here that can renew or sign in. */
  function renewOffer(
    provider: UsageLimitProvider,
    state: UsageLimitState
  ): { renew?: UsageLimitRenew } {
    // Renewing runs the real install's own tool on its real sign-in: never from an isolated profile.
    if (!hostSignIns) return {}
    if (!(provider in RENEWABLE) || (state !== 'expired' && state !== 'missing')) return {}
    if (!findCli(provider as RenewableProvider)) return {}
    // Claude Code renews an expired token by itself; anything else needs its browser sign-in.
    return { renew: provider === 'claude' && state === 'expired' ? 'renew' : 'sign_in' }
  }

  /** The sign-in still waiting on the browser. One at a time: a new one ends it. */
  let openSignIn:
    | { provider: UsageLimitProvider; abort: AbortController; ended: Promise<void> }
    | undefined
  const cancelRenew = (provider: UsageLimitProvider) => {
    if (openSignIn?.provider === provider) openSignIn.abort.abort()
  }

  async function renew(provider: UsageLimitProvider) {
    if (!(provider in RENEWABLE)) throw new Error('no sign-in for provider')
    if (!hostSignIns) throw new Error('isolated_profile')
    const cli = findCli(provider as RenewableProvider)
    if (!cli) throw new Error('cli_not_found')
    const fresh = async () => {
      // A read that began before the tool ran holds the old sign-in.
      inFlight.delete(provider)
      return (await fetchProvider(provider)).reading.state
    }
    const before = openSignIn
    before?.abort.abort()
    const abort = new AbortController()
    const ended = Promise.withResolvers<void>()
    openSignIn = { provider, abort, ended: ended.promise }
    try {
      // The tool's local callback port is free again only once it has ended.
      if (before) await before.ended
      if (abort.signal.aborted) return read()
      if (provider === 'claude') {
        // Claude Code refreshes its own token before any request, and keeps the new one where it
        // keeps the old. One tiny answer on Haiku is the lightest request it makes.
        if ((cache.get(provider)?.reading.state ?? 'expired') === 'expired') {
          await runCli(
            [cli, '-p', '--model', 'haiku', '--max-turns', '1', 'Reply OK'],
            RENEW_TIMEOUT_MS,
            abort.signal
          )
          if ((await fresh()) === 'ok') return read()
        }
        if (!abort.signal.aborted)
          await runCli([cli, 'auth', 'login'], SIGN_IN_TIMEOUT_MS, abort.signal)
      } else {
        await runCli([cli, 'login'], SIGN_IN_TIMEOUT_MS, abort.signal)
      }
    } finally {
      ended.resolve()
    }
    if (provider !== 'antigravity')
      await input.signedIn?.(RENEWABLE[provider as 'claude' | 'codex']).catch(() => undefined)
    await fresh()
    return read()
  }

  function sourceLabel(provider: UsageLimitProvider): string {
    if (provider === 'cursor' && storedKey('cursor')) return 'Session cookie'
    if (ACCEPTS_KEY.has(provider) && provider !== 'cursor' && storedKey(provider)) return 'API key'
    return {
      claude: 'Claude Code sign-in',
      codex: 'Codex sign-in',
      antigravity: 'Antigravity CLI',
      cursor: 'Cursor sign-in',
      opencode: 'OpenCode sign-in',
      minimax: 'MiniMax API key',
      deepseek: 'DeepSeek API key',
      openrouter: 'OpenRouter API key',
      moonshot: 'Moonshot API key',
      kilo: 'Kilo API key',
    }[provider]
  }

  function missingText(provider: UsageLimitProvider): string {
    if (!hostSignIns)
      return provider === 'cursor'
        ? 'Paste a session cookie for this profile'
        : ACCEPTS_KEY.has(provider)
          ? 'Paste a key for this profile'
          : 'Not read in this profile'
    return {
      claude: findCli('claude') ? 'Sign in to Claude Code' : 'Install Claude Code to sign in',
      codex: findCli('codex') ? 'Sign in to Codex with ChatGPT' : 'Install Codex to sign in',
      antigravity: 'Install and sign in to Antigravity',
      cursor: 'Sign in to Cursor',
      opencode: 'Add an OpenCode key',
      minimax: 'Add a MiniMax API key',
      deepseek: 'Add a DeepSeek API key',
      openrouter: 'Add an OpenRouter API key',
      moonshot: 'Add a Moonshot API key',
      kilo: 'Add a Kilo API key',
    }[provider]
  }

  async function connect(
    provider: UsageLimitProvider,
    connected: boolean,
    key?: string | null,
    profileId?: string
  ) {
    if (!USAGE_LIMIT_PROVIDERS.includes(provider)) throw new Error('unknown provider')
    if (profileId !== undefined) {
      if (key !== undefined) throw new Error('no key for a provider account')
      if (!(input.profiles?.() ?? []).some((profile) => profile.id === profileId))
        throw new Error('unknown provider account')
      updateStored((stored) => ({
        ...stored,
        profiles: { ...stored.profiles, [profileId]: connected },
      }))
      profileCache.delete(profileId)
      profileInFlight.delete(profileId)
      return read({ refresh: true })
    }
    if (key !== undefined) {
      if (!ACCEPTS_KEY.has(provider)) throw new Error('no key for provider')
      if (!input.keys) throw new Error('key store unavailable')
      const trimmed = key?.trim() ?? ''
      if (trimmed.length > 8192) throw new Error('key too long')
      if (trimmed) input.keys.set(provider, trimmed)
      else input.keys.delete(provider)
      await input.keys.flushed?.()
    }
    updateStored((stored) => {
      const choices = { ...stored.connected, [provider]: connected }
      // On with a pasted key is no consent to read the tool's own sign-in: once the key is removed
      // the row waits for Connect again.
      if (key !== undefined && !key?.trim() && connected) delete choices[provider]
      return { ...stored, connected: choices }
    })
    cache.delete(provider)
    // A read still running holds the old key.
    inFlight.delete(provider)
    persistCache()
    return read({ refresh: true })
  }

  return { read, connect, renew, cancelRenew, systemIdentity }
}

/** Where an isolated account's sign-in file lives in its config home. */
function profileFile(profile: UsageProfileSource) {
  return profile.family === 'codex'
    ? join(profile.home, 'auth.json')
    : join(profile.home, '.credentials.json')
}

/** Where a reading's figures come from: the provider's answer, or the tool's own session log. */
function basisOf(reading: Reading): Pick<UsageLimitAccount, 'basis'> {
  if (reading.windows.length === 0 && reading.balance === undefined) return {}
  return { basis: reading.observedAt !== undefined ? 'session_log' : 'provider' }
}

/**
 * Marks every row whose account another row already shows: the same verified account key, read from
 * the provider's own ids. The first row with figures shows the account, else the first turned on; a
 * row that is off or signed out shows nothing, so it neither counts an account nor is counted. A row
 * with no verified key is never matched (a display name or an email is not an identity), so it can
 * only be shown on its own, never merged or dropped.
 */
export function markSameAccounts(
  accounts: readonly UsageLimitAccount[]
): readonly UsageLimitAccount[] {
  const keyOf = (account: UsageLimitAccount) =>
    account.identity === 'verified' &&
    account.accountKey &&
    account.state !== 'off' &&
    account.state !== 'missing'
      ? `${account.provider}:${account.accountKey}`
      : undefined
  const hasFigures = (account: UsageLimitAccount) =>
    account.windows.length > 0 || account.balance !== undefined
  const shown = new Map<string, UsageLimitAccount>()
  for (const account of accounts) {
    const key = keyOf(account)
    if (!key) continue
    const earlier = shown.get(key)
    if (!earlier || (!hasFigures(earlier) && hasFigures(account))) shown.set(key, account)
  }
  return accounts.map((account) => {
    const key = keyOf(account)
    const owner = key ? shown.get(key) : undefined
    if (!owner || owner === account) return account
    const name = owner.profileLabel ? `${owner.label} (${owner.profileLabel})` : owner.label
    return { ...account, sameAccountAs: name }
  })
}

/** How long a reading taken for another machine stands before the next one reads again. */
const PEER_SNAPSHOT_MS = 60_000

/**
 * This machine's latest usage-limit rows for the person's other machines (`peer.usage.limits`,
 * adea#403). However many machines ask, rows are read at most once a minute, without a refresh,
 * so each provider is still asked no more often than its own cache allows. Only the fields
 * `peerUsageSnapshot` lists leave the machine.
 */
export function createPeerUsageSnapshots(
  read: UsageLimitsHost['read'],
  now: () => number = Date.now
): () => Promise<PeerUsageSnapshot> {
  let last: { at: number; snapshot: PeerUsageSnapshot } | undefined
  let pending: Promise<PeerUsageSnapshot> | undefined
  return () => {
    if (last && now() - last.at < PEER_SNAPSHOT_MS) return Promise.resolve(last.snapshot)
    pending ??= read()
      .then((rows) => {
        const at = now()
        const snapshot = peerUsageSnapshot(rows, new Date(at))
        last = { at, snapshot }
        return snapshot
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
}

/**
 * A window that reset since it was read says nothing used since: it shows as unused, and with no
 * reset time, since the next one is unknown until the next read.
 */
function resetPassed(windows: readonly UsageLimitWindow[], now: number): UsageLimitWindow[] {
  return windows.map((window) => {
    if (!window.resetsAt || Date.parse(window.resetsAt) >= now) return window
    const { resetsAt: _passed, ...rest } = window
    return { ...rest, usedPercent: 0 }
  })
}

/** `<userId>%3A%3A<token>`: the cookie cursor.com sets, rebuilt from the app's access token. */
function sessionCookie(token: string): string | undefined {
  const user = tokenUser(token)
  return user ? `${user}%3A%3A${token}` : undefined
}

function tokenUser(token: string): string | undefined {
  const sub = decodeJwt(token)?.sub
  return typeof sub === 'string' ? sub.split('|').pop() || undefined : undefined
}

/** The user id in a Cursor access token or in a pasted session cookie. */
function cursorUser(value: string): string | undefined {
  const cookie = value.replace(/^WorkosCursorSessionToken=/, '').trim()
  const [user, token] = cookie.split(/%3A%3A|::/)
  return token === undefined ? tokenUser(cookie) : user || undefined
}
