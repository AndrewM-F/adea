/*
 * Usage limits from the person's other machines (adea#403). Each machine reads provider usage only
 * from the sign-ins kept on it; a machine this app may read (a direct pairing or an account
 * machine, as `dev.peer.list` lists them) answers `peer.usage.limits` with its latest rows
 * (@adea-ai/types/peer-usage-limits). The reader asks only while Settings › Providers › Usage
 * limits is open, at most a few machines at once, reuses an answer for a minute and waits before
 * asking a machine that failed again: it never polls. A machine that cannot be read keeps its last
 * answer, shown as stale.
 *
 * `mergeMachineUsage` then shows each provider account once: rows merge only when both carry the
 * same verified account key (a digest of the provider's own account ids, never a name or an
 * email). Every other row is listed under its machine.
 */
import type { PeerMachine } from '@adea-ai/types/dev-runtime'
import {
  parsePeerUsageSnapshot,
  type PeerUsageAccount,
  type PeerUsageSnapshot,
  type PeerUsageWindow,
} from '@adea-ai/types/peer-usage-limits'

import type { MachineUsage, UsageLimitAccount } from './platform'

/** How long a machine's answer is reused before the pane asks it again. */
const FRESH_MS = 60_000
/** How long the pane waits before asking a machine that just failed again. */
const RETRY_MS = 30_000
/** An answer older than this is shown as stale even when the machine was just read. */
const STALE_MS = 15 * 60_000
/** The most machines read, and the most asked at once. */
const MAX_MACHINES = 16
const CONCURRENCY = 4
/** The longest one machine's answer is waited for. */
const ASK_TIMEOUT_MS = 15_000

type Entry = { snapshot?: PeerUsageSnapshot; readAt?: number; failedAt?: number }

/** The fields of a listed machine the reader uses. */
export type UsagePeer = Pick<
  PeerMachine,
  'machineId' | 'name' | 'nickname' | 'grant' | 'state' | 'usageLimits'
>

const MESSAGES: Partial<Record<PeerUsageAccount['state'], string>> = {
  expired: 'Sign-in expired there',
  error: 'Could not be read there',
}

/** A window that reset since it was read shows as unused, as this machine's own do. */
const resetPassed = (window: PeerUsageWindow, now: number): PeerUsageWindow => {
  if (!window.resetsAt || Date.parse(window.resetsAt) >= now) return window
  const { resetsAt: _passed, ...rest } = window
  return { ...rest, usedPercent: 0 }
}

/** A row another machine reported, as the pane draws it: read only, with nothing to change. */
function accountOf(account: PeerUsageAccount, now: number): UsageLimitAccount {
  const message = MESSAGES[account.state]
  return {
    provider: account.provider,
    kind: account.kind,
    family: account.family,
    label: account.label,
    source: '',
    detected: true,
    connected: true,
    needsConsent: false,
    acceptsKey: false,
    hasKey: false,
    state: account.state,
    ...(account.plan ? { plan: account.plan } : {}),
    ...(message ? { message } : {}),
    windows: account.windows.map((window) => resetPassed(window, now)),
    ...(account.balance ? { balance: account.balance } : {}),
    ...(account.fetchedAt ? { fetchedAt: account.fetchedAt } : {}),
    ...(account.stale ? { stale: true } : {}),
    ...(account.basis ? { basis: account.basis } : {}),
    ...(account.profileLabel ? { profileLabel: account.profileLabel } : {}),
    identity: account.identity,
    ...(account.accountKey ? { accountKey: account.accountKey } : {}),
  }
}

const live = (peer: UsagePeer) =>
  peer.grant === 'live' && peer.state !== 'revoked' && peer.state !== 'unreachable'

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** Reads the other machines' usage-limit rows, cached as above. */
export function createMachineUsageReader(input: {
  /** The machines this app may read (`dev.peer.list`). */
  list(refresh: boolean): Promise<readonly UsagePeer[]>
  /** One machine's raw `peer.usage.limits` answer. */
  ask(machineId: string): Promise<unknown>
  now?: () => number
  timeoutMs?: number
}): (options?: Readonly<{ refresh?: boolean }>) => Promise<readonly MachineUsage[]> {
  const now = input.now ?? Date.now
  const entries = new Map<string, Entry>()
  let pending: Promise<readonly MachineUsage[]> | undefined

  const due = (entry: Entry | undefined, refresh: boolean) => {
    if (refresh) return true
    if (entry?.failedAt !== undefined && now() - entry.failedAt < RETRY_MS) return false
    return entry?.readAt === undefined || now() - entry.readAt >= FRESH_MS
  }

  const ask = async (peer: UsagePeer) => {
    const entry = entries.get(peer.machineId) ?? {}
    try {
      const snapshot = parsePeerUsageSnapshot(
        await within(input.ask(peer.machineId), input.timeoutMs ?? ASK_TIMEOUT_MS)
      )
      if (!snapshot) throw new Error('malformed answer')
      entries.set(peer.machineId, { snapshot, readAt: now() })
    } catch {
      entries.set(peer.machineId, { ...entry, failedAt: now() })
    }
  }

  const view = (peer: UsagePeer): MachineUsage => {
    const name = peer.nickname ?? peer.name
    const base = { machineId: peer.machineId, name }
    if (live(peer) && !peer.usageLimits) return { ...base, status: 'unsupported', accounts: [] }
    const entry = entries.get(peer.machineId)
    const snapshot = entry?.snapshot
    if (!snapshot) return { ...base, status: 'unavailable', accounts: [] }
    const failedSince =
      entry.failedAt !== undefined && (entry.readAt === undefined || entry.failedAt > entry.readAt)
    const current = live(peer) && !failedSince && now() - Date.parse(snapshot.observedAt) < STALE_MS
    return {
      ...base,
      status: current ? 'current' : 'stale',
      observedAt: snapshot.observedAt,
      accounts: snapshot.accounts.map((account) => accountOf(account, now())),
    }
  }

  const readAll = async (refresh: boolean): Promise<readonly MachineUsage[]> => {
    // A machine that revoked this app is no longer read, nor is what it said shown.
    const peers = (await input.list(refresh))
      .filter((peer) => peer.grant !== 'revoked' && peer.state !== 'revoked')
      .slice(0, MAX_MACHINES)
    const listed = new Set(peers.map((peer) => peer.machineId))
    for (const id of entries.keys()) if (!listed.has(id)) entries.delete(id)
    const queue = peers.filter(
      (peer) => live(peer) && peer.usageLimits && due(entries.get(peer.machineId), refresh)
    )
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        for (let peer = queue.shift(); peer; peer = queue.shift()) await ask(peer)
      })
    )
    return peers.map(view)
  }

  return (options) => {
    // Two opens at once share one round of reads.
    pending ??= readAll(options?.refresh === true).finally(() => {
      pending = undefined
    })
    return pending
  }
}

/** Whether a row has figures to show: windows or a balance, read now or kept from before. */
const hasFigures = (account: UsageLimitAccount) =>
  (account.state === 'ok' || account.stale === true) &&
  (account.windows.length > 0 || account.balance !== undefined)

const accountKeyOf = (account: UsageLimitAccount) =>
  account.identity === 'verified' && account.accountKey && !account.sameAccountAs
    ? `${account.provider}:${account.accountKey}`
    : undefined

const newer = (left: UsageLimitAccount, right: UsageLimitAccount) => {
  const leftAt = left.fetchedAt ?? ''
  const rightAt = right.fetchedAt ?? ''
  return leftAt !== rightAt && Date.parse(leftAt) > Date.parse(rightAt)
}

/** One row folded into the row that already shows its account. */
function fold(owner: UsageLimitAccount, other: UsageLimitAccount, name: string): UsageLimitAccount {
  const alsoOn = owner.alsoOn?.includes(name) ? owner.alsoOn : [...(owner.alsoOn ?? []), name]
  // A row with no figures of its own (its read failed, with nothing kept) shows the freshest
  // figures another machine read for the same account. A row turned off here stays off.
  const adopt =
    owner.state !== 'off' &&
    hasFigures(other) &&
    (!hasFigures(owner) || (owner.readOn !== undefined && newer(other, owner)))
  if (!adopt) return alsoOn === owner.alsoOn ? owner : { ...owner, alsoOn }
  return {
    ...owner,
    state: other.state,
    plan: other.plan ?? owner.plan,
    message: other.message,
    windows: other.windows,
    balance: other.balance,
    fetchedAt: other.fetchedAt,
    stale: other.stale,
    basis: other.basis,
    readOn: name,
    alsoOn,
  }
}

export type MergedMachineUsage = MachineUsage & Readonly<{ merged: number }>

/**
 * This machine's rows and the other machines', with each verified account shown once: the first
 * row that shows it (this machine's before any other) keeps it and names the other machines it is
 * signed in on. A row without a verified key is never merged; it stays under its machine.
 */
export function mergeMachineUsage(
  local: readonly UsageLimitAccount[],
  machines: readonly MachineUsage[]
): Readonly<{ accounts: readonly UsageLimitAccount[]; machines: readonly MergedMachineUsage[] }> {
  const owners = new Map<string, { rows: UsageLimitAccount[]; index: number }>()
  const accounts = [...local]
  accounts.forEach((account, index) => {
    const key = accountKeyOf(account)
    if (key && !owners.has(key)) owners.set(key, { rows: accounts, index })
  })
  const merged = machines.map((machine) => {
    const rows: UsageLimitAccount[] = []
    let folded = 0
    for (const account of machine.accounts) {
      const key = accountKeyOf(account)
      const owner = key ? owners.get(key) : undefined
      if (!owner) {
        rows.push(account)
        if (key) owners.set(key, { rows, index: rows.length - 1 })
        continue
      }
      folded += 1
      owner.rows[owner.index] = fold(owner.rows[owner.index]!, account, machine.name)
    }
    return { ...machine, accounts: rows, merged: folded }
  })
  return { accounts, machines: merged }
}
