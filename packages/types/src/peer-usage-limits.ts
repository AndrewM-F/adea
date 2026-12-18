/*
 * Usage limits across a person's machines (adea#403): what a paired machine answers to
 * `peer.usage.limits`, its latest usage-limit rows and nothing else.
 *
 * Each machine reads provider usage only from the sign-ins kept on it. Another machine this app
 * may read (a direct pairing or one of the person's account machines) answers with its own last
 * reading, so the same provider account signed in on two machines can be shown once. The answer
 * is built by `peerUsageSnapshot` from a fixed list of fields: no credential, token, key, cookie,
 * sign-in path, provider message or profile id ever leaves the machine. An account's identity is
 * the verified `accountKey` digest of the provider's own account ids (never a name or an email),
 * and only a verified key may merge two rows. The asking side reads the answer through
 * `parsePeerUsageSnapshot`, which bounds and checks every field again.
 */

/** The peer operation that answers a machine's latest usage-limit rows. */
export const PEER_USAGE_LIMITS_OPERATION = 'peer.usage.limits'

/** The usage providers a machine may report (desktop shell usage-limits.ts USAGE_LIMIT_PROVIDERS). */
export const PEER_USAGE_PROVIDERS = [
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

export type PeerUsageProvider = (typeof PEER_USAGE_PROVIDERS)[number]

/** The most accounts one machine's answer carries. */
export const PEER_USAGE_MAX_ACCOUNTS = 32
/** The most windows one account carries. */
export const PEER_USAGE_MAX_WINDOWS = 12

export type PeerUsageWindow = Readonly<{
  id: string
  label: string
  usedPercent: number
  resetsAt?: string
  kind?: 'session' | 'weekly' | 'monthly' | 'other'
  windowSeconds?: number
  modelFamily?: string
}>

export type PeerUsageBalance = Readonly<{
  remaining: number
  currency: string
  limit?: number
  spent?: number
}>

/** One account's usage on the machine that answered. */
export type PeerUsageAccount = Readonly<{
  provider: PeerUsageProvider
  kind: 'subscription' | 'api_credits'
  family: string
  label: string
  /** The person's name for an isolated provider account there. */
  profileLabel?: string
  /** `ok`: read; `expired` or `error`: the latest read there failed. */
  state: 'ok' | 'expired' | 'error'
  plan?: string
  windows: readonly PeerUsageWindow[]
  balance?: PeerUsageBalance
  fetchedAt?: string
  /** The figures are the last good reading; the latest read there failed. */
  stale?: true
  basis?: 'provider' | 'session_log'
  identity: 'verified' | 'unverified'
  /** Present only with a verified identity: the digest of the provider's own account ids. */
  accountKey?: string
}>

export type PeerUsageSnapshot = Readonly<{
  v: 1
  /** When the machine took this reading. */
  observedAt: string
  accounts: readonly PeerUsageAccount[]
}>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const ACCOUNT_KEY = /^[0-9a-f]{32}$/
const WINDOW_ID = /^[A-Za-z0-9._:-]{1,64}$/
const FAMILY = /^[a-z0-9-]{1,48}$/
const CURRENCY = /^[A-Za-z]{1,16}$/
/** Whether a string holds a control character (a line break, an escape). */
const hasControl = (value: string) =>
  [...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)

/** A short display string, or undefined: no control characters, at most `max` characters. */
function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  if (hasControl(value)) return undefined
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > max) return undefined
  return trimmed
}

/** An ISO time that parses, normalised. */
function time(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40) return undefined
  const at = Date.parse(value)
  return Number.isFinite(at) ? new Date(at).toISOString() : undefined
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

function parseWindow(value: unknown): PeerUsageWindow | undefined {
  if (!isRecord(value)) return undefined
  const id = typeof value.id === 'string' && WINDOW_ID.test(value.id) ? value.id : undefined
  const label = text(value.label, 64)
  if (!id || !label || !finite(value.usedPercent)) return undefined
  const resetsAt = time(value.resetsAt)
  const kind =
    value.kind === 'session' ||
    value.kind === 'weekly' ||
    value.kind === 'monthly' ||
    value.kind === 'other'
      ? value.kind
      : undefined
  const seconds =
    finite(value.windowSeconds) && value.windowSeconds > 0 && value.windowSeconds <= 400 * 86_400
      ? Math.round(value.windowSeconds)
      : undefined
  const modelFamily = text(value.modelFamily, 32)
  return {
    id,
    label,
    usedPercent: Math.max(0, Math.min(100, value.usedPercent)),
    ...(resetsAt ? { resetsAt } : {}),
    ...(kind ? { kind } : {}),
    ...(seconds !== undefined ? { windowSeconds: seconds } : {}),
    ...(modelFamily ? { modelFamily } : {}),
  }
}

function parseBalance(value: unknown): PeerUsageBalance | undefined {
  if (!isRecord(value) || !finite(value.remaining)) return undefined
  const currency =
    typeof value.currency === 'string' && CURRENCY.test(value.currency) ? value.currency : undefined
  if (!currency) return undefined
  return {
    remaining: value.remaining,
    currency,
    ...(finite(value.limit) ? { limit: value.limit } : {}),
    ...(finite(value.spent) ? { spent: value.spent } : {}),
  }
}

function parseAccount(value: unknown): PeerUsageAccount | undefined {
  if (!isRecord(value)) return undefined
  const provider = PEER_USAGE_PROVIDERS.find((item) => item === value.provider)
  const kind =
    value.kind === 'subscription' || value.kind === 'api_credits' ? value.kind : undefined
  const family = typeof value.family === 'string' && FAMILY.test(value.family) ? value.family : ''
  const label = text(value.label, 64)
  const state =
    value.state === 'ok' || value.state === 'expired' || value.state === 'error'
      ? value.state
      : undefined
  if (!provider || !kind || !family || !label || !state) return undefined
  const windows = Array.isArray(value.windows)
    ? value.windows.slice(0, PEER_USAGE_MAX_WINDOWS).flatMap((item) => parseWindow(item) ?? [])
    : []
  const balance = parseBalance(value.balance)
  const profileLabel = text(value.profileLabel, 64)
  const plan = text(value.plan, 64)
  const fetchedAt = time(value.fetchedAt)
  const basis =
    value.basis === 'provider' || value.basis === 'session_log' ? value.basis : undefined
  const accountKey =
    value.identity === 'verified' &&
    typeof value.accountKey === 'string' &&
    ACCOUNT_KEY.test(value.accountKey)
      ? value.accountKey
      : undefined
  return {
    provider,
    kind,
    family,
    label,
    ...(profileLabel ? { profileLabel } : {}),
    state,
    ...(plan ? { plan } : {}),
    windows,
    ...(balance ? { balance } : {}),
    ...(fetchedAt ? { fetchedAt } : {}),
    ...(value.stale === true ? { stale: true as const } : {}),
    ...(basis ? { basis } : {}),
    // A verified identity without a well-formed key is no identity at all.
    ...(accountKey ? { identity: 'verified' as const, accountKey } : { identity: 'unverified' }),
  }
}

/**
 * A machine's answer to `peer.usage.limits`, strictly: a malformed answer is undefined, a malformed
 * account or window is left out, and at most PEER_USAGE_MAX_ACCOUNTS accounts are kept.
 */
export function parsePeerUsageSnapshot(value: unknown): PeerUsageSnapshot | undefined {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.accounts)) return undefined
  const observedAt = time(value.observedAt)
  if (!observedAt) return undefined
  return {
    v: 1,
    observedAt,
    accounts: value.accounts
      .slice(0, PEER_USAGE_MAX_ACCOUNTS)
      .flatMap((item) => parseAccount(item) ?? []),
  }
}

/**
 * The answer a machine gives about its own usage-limit rows (the desktop shell's
 * `UsageLimitAccount`): only rows the person turned on and that were read, and of each only the
 * fields listed in `PeerUsageAccount`. Everything else a row holds (where its sign-in lives, the
 * provider's own message, a profile id, whether a key is stored) stays on the machine.
 */
export function peerUsageSnapshot(
  rows: readonly Readonly<Record<string, unknown>>[],
  observedAt: Date
): PeerUsageSnapshot {
  const picked = rows
    .filter((row) => row.connected === true && row.sameAccountAs === undefined)
    .map((row) => ({
      provider: row.provider,
      kind: row.kind,
      family: row.family,
      label: row.label,
      profileLabel: row.profileLabel,
      state: row.state,
      plan: row.plan,
      windows: row.windows,
      balance: row.balance,
      fetchedAt: row.fetchedAt,
      stale: row.stale,
      basis: row.basis,
      identity: row.identity,
      accountKey: row.accountKey,
    }))
  return (
    parsePeerUsageSnapshot({ v: 1, observedAt: observedAt.toISOString(), accounts: picked }) ?? {
      v: 1,
      observedAt: observedAt.toISOString(),
      accounts: [],
    }
  )
}
