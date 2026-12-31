// Hot-path helpers for the guest-share dialog: project only the messages the dialog can offer,
// keep unchanged share rows and device keys without reparsing or reserializing them, and status a
// row from one clock reading and one expiry parse.
import {
  type ApiGuestShare,
  GUEST_SNAPSHOT_MAX_MESSAGES,
  GUEST_SNAPSHOT_MAX_TEXT,
} from '@adea-ai/api-client/guest-shares'
import type { AgentSummary, OpenedMessage } from '@adea-ai/types'

import type { ShareableMessage } from './guest-share-model'

/** A message offered to the owner, with the owner's label left to the dialog. */
export type ProjectedShareableMessage = Readonly<{
  id: string
  /** Null when the current owner wrote it, so typing their name only redraws the label. */
  author: string | null
  role: 'person' | 'agent'
  text: string
  at: string
  description: string
}>

/**
 * The latest {@link GUEST_SNAPSHOT_MAX_MESSAGES} readable messages, oldest first. Scans from the
 * end so a long conversation does not read or allocate the messages it cannot offer.
 */
export function projectShareableMessages(
  messages: readonly OpenedMessage[],
  agents: ReadonlyMap<string, AgentSummary>,
  currentUserId: string | undefined
): ProjectedShareableMessage[] {
  const shown: ProjectedShareableMessage[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (!(index in messages)) continue
    const message = messages[index]!
    const text = message.deleted ? '' : (message.bodyText ?? '').trim()
    if (!text || message.sender.kind === 'system') continue
    const sender = message.sender
    const agent = sender.kind === 'agent'
    const author = agent
      ? (agents.get(sender.agentId)?.name ?? 'Agent')
      : sender.userId === currentUserId
        ? null
        : 'Teammate'
    const clipped = text.slice(0, GUEST_SNAPSHOT_MAX_TEXT)
    shown.push({
      id: message.id,
      author,
      role: agent ? 'agent' : 'person',
      text: clipped,
      at: message.createdAt,
      description: clipped.length > 160 ? `${clipped.slice(0, 160)}…` : clipped,
    })
    if (shown.length === GUEST_SNAPSHOT_MAX_MESSAGES) break
  }
  shown.reverse()
  return shown
}

/** The label a guest sees for a projected message, with the owner's chosen name. */
export const shareableMessageAuthor = (
  message: ProjectedShareableMessage,
  ownerLabel: string
): string => message.author ?? ownerLabel

/** The snapshot entry for one projected message, with the owner's chosen name resolved. */
export function resolveShareableMessage(
  message: ProjectedShareableMessage,
  ownerLabel: string
): ShareableMessage {
  return {
    id: message.id,
    author: shareableMessageAuthor(message, ownerLabel),
    role: message.role,
    text: message.text,
    at: message.at,
  }
}

/** A row's liveness and status from one expiry parse and one clock reading. */
export function guestShareRowStatus(
  share: ApiGuestShare,
  now: number
): Readonly<{ live: boolean; state: string }> {
  const expires = Date.parse(share.expiresAt)
  const live = !share.revokedAt && expires > now
  const state = share.revokedAt
    ? 'Revoked'
    : expires <= now
      ? 'Expired'
      : !share.firstOpenedAt
        ? 'Not opened yet'
        : share.openCount === 1
          ? 'Opened once'
          : `Opened ${String(share.openCount)} times`
  return { live, state }
}

const sameGuestShare = (a: ApiGuestShare, b: ApiGuestShare) =>
  a.id === b.id &&
  a.allowFeedback === b.allowFeedback &&
  a.expiresAt === b.expiresAt &&
  a.revokedAt === b.revokedAt &&
  a.firstOpenedAt === b.firstOpenedAt &&
  a.lastOpenedAt === b.lastOpenedAt &&
  a.openCount === b.openCount &&
  a.bound === b.bound &&
  a.createdAt === b.createdAt

/**
 * The owner's list after a read: keeps unchanged rows and returns the previous list when nothing
 * changed, without serializing every row to compare them.
 */
export function mergeGuestShareRows(
  previous: readonly ApiGuestShare[] | 'off' | 'failed' | undefined,
  next: readonly ApiGuestShare[]
): readonly ApiGuestShare[] {
  if (!Array.isArray(previous)) return next
  if (previous.length === next.length) {
    let unchanged = true
    for (let index = 0; index < next.length; index += 1) {
      const before = previous[index]!
      const after = next[index]!
      if (before !== after && (before.id !== after.id || !sameGuestShare(before, after))) {
        unchanged = false
        break
      }
    }
    if (unchanged) return previous
  }
  const kept = new Map(previous.map((share) => [share.id, share]))
  let changed = previous.length !== next.length
  const merged = next.map((share, index) => {
    const before = kept.get(share.id)
    const same = before !== undefined && (before === share || sameGuestShare(before, share))
    if (!same || previous[index] !== before) changed = true
    return same ? before : share
  })
  return changed ? merged : previous
}

const KEYS = 'adea.guest-share-keys.v1'

type CachedKey = {
  key: string
  channelId?: string
  expiresAt?: string
  expiresAtMs?: number
}

type CachedKeys = Readonly<{
  raw: string
  entries: Map<string, CachedKey>
  readFailed?: boolean
}>

export type GuestShareKeyStore = Readonly<{
  get: (shareId: string) => string | undefined
  set: (
    shareId: string,
    key: string,
    share: Readonly<{ channelId: string; expiresAt: string }>
  ) => void
  prune: (channelId: string, listed: readonly ApiGuestShare[], now?: number) => void
}>

/** The device's kept guest-share keys, reading storage through a raw-string cache. */
export function createGuestShareKeyStore(
  storage: Storage | undefined = globalThis.localStorage
): GuestShareKeyStore {
  let cache: CachedKeys | undefined
  const expiryCache = new Map<string, number>()

  const parseExpiry = (iso: string): number => {
    const cached = expiryCache.get(iso)
    if (cached !== undefined || expiryCache.has(iso)) return cached!
    const parsed = Date.parse(iso)
    if (expiryCache.size >= 4096) expiryCache.clear()
    expiryCache.set(iso, parsed)
    return parsed
  }

  const parseEntries = (raw: string): Map<string, CachedKey> => {
    const entries = new Map<string, CachedKey>()
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return entries
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return entries
    for (const [id, value] of Object.entries(parsed)) {
      if (typeof value === 'string') {
        entries.set(id, { key: value })
        continue
      }
      if (typeof value !== 'object' || value === null) continue
      const { key, channelId, expiresAt } = value as Record<string, unknown>
      if (typeof key !== 'string') continue
      const entry: CachedKey = { key }
      if (typeof channelId === 'string') entry.channelId = channelId
      if (typeof expiresAt === 'string') {
        entry.expiresAt = expiresAt
        entry.expiresAtMs = parseExpiry(expiresAt)
      }
      entries.set(id, entry)
    }
    return entries
  }

  const read = (): CachedKeys => {
    let raw: string
    try {
      raw = storage?.getItem(KEYS) ?? '{}'
    } catch {
      return { raw: '{}', entries: new Map(), readFailed: true }
    }
    if (cache?.raw === raw) return cache
    cache = { raw, entries: parseEntries(raw) }
    return cache
  }

  const write = (entries: Map<string, CachedKey>) => {
    const output: Record<string, Readonly<Omit<CachedKey, 'expiresAtMs'>>> = {}
    for (const [id, entry] of entries) {
      output[id] = {
        key: entry.key,
        ...(entry.channelId !== undefined ? { channelId: entry.channelId } : {}),
        ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
      }
    }
    const raw = JSON.stringify(output)
    storage?.setItem(KEYS, raw)
    cache = { raw, entries }
  }

  return {
    get(shareId: string): string | undefined {
      return read().entries.get(shareId)?.key
    },
    set(shareId: string, key: string, share: Readonly<{ channelId: string; expiresAt: string }>) {
      const entries = new Map(read().entries)
      entries.set(shareId, {
        key,
        channelId: share.channelId,
        expiresAt: share.expiresAt,
        expiresAtMs: parseExpiry(share.expiresAt),
      })
      write(entries)
    },
    prune(channelId: string, listed: readonly ApiGuestShare[], now = Date.now()) {
      const { raw, entries, readFailed } = read()
      if (entries.size === 0) {
        if (storage !== undefined && (raw !== '{}' || readFailed === true)) write(new Map())
        return
      }
      let live: Set<string> | undefined
      const liveIds = () => {
        if (live !== undefined) return live
        live = new Set()
        for (const share of listed) {
          if (share.revokedAt) continue
          if (parseExpiry(share.expiresAt) > now) live.add(share.id)
        }
        return live
      }
      let shown: Set<string> | undefined
      const shownIds = () => {
        shown ??= new Set(listed.map(({ id }) => id))
        return shown
      }
      const drops = (id: string, entry: CachedKey) => {
        if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= now) return true
        if (entry.channelId === undefined) return shownIds().has(id) && !liveIds().has(id)
        return entry.channelId === channelId && !liveIds().has(id)
      }
      let changed = false
      for (const [id, entry] of entries) {
        if (drops(id, entry)) {
          changed = true
          break
        }
      }
      if (!changed) return
      const kept = new Map<string, CachedKey>()
      for (const [id, entry] of entries) {
        if (!drops(id, entry)) kept.set(id, entry)
      }
      write(kept)
    },
  }
}
