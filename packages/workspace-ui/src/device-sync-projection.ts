// Projections and bounded caches for Settings › Sync. The shell reports a fresh status object on
// every poll, so equal values must not re-run badge/usage projections or format the same timestamp
// and byte counts again. Pure helpers keep the rules testable without mounting the panel.
import { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'
import type { DeviceSyncStatus } from './platform'

export type DeviceSyncBadgeVariant = 'success' | 'warning' | 'destructive' | 'info' | 'secondary'

export type DeviceSyncBadge = Readonly<{
  label: string
  variant: DeviceSyncBadgeVariant
  busy?: boolean
}>

export type DeviceSyncUsage = NonNullable<DeviceSyncStatus['usage']>
export type DeviceSyncApproval = NonNullable<DeviceSyncStatus['approval']>
export type DeviceSyncKinds = DeviceSyncStatus['kinds']

const CACHE_LIMIT = 64

export type DeviceSyncFormat = Readonly<{
  /** `formatSyncBytes` with a bounded value cache. */
  bytes(bytes: number): string
  /** `lastSyncedPhrase` with cached timestamp parsing and formatted relative labels. */
  phrase(iso: string | undefined, now: number): string
}>

/**
 * Builds the formatter pair used by the panel. Formatting is injected so tests can count the raw
 * calls; the caches are bounded and cleared as a whole so a long-lived window keeps no history.
 */
export function createDeviceSyncFormat(
  formatBytes: (bytes: number) => string = formatSyncBytes,
  formatPhrase: (iso: string | undefined, now: number) => string = lastSyncedPhrase
): DeviceSyncFormat {
  const bytesCache = new Map<number, string>()
  const parsedCache = new Map<string, number>()
  const phraseCache = new Map<string, string>()

  const bytes = (value: number): string => {
    const cached = bytesCache.get(value)
    if (cached !== undefined) return cached
    const label = formatBytes(value)
    if (bytesCache.size >= CACHE_LIMIT) bytesCache.clear()
    bytesCache.set(value, label)
    return label
  }

  const phrase = (iso: string | undefined, now: number): string => {
    if (!iso) return ''
    let at = parsedCache.get(iso)
    if (at === undefined) {
      if (parsedCache.size >= CACHE_LIMIT) parsedCache.clear()
      at = Date.parse(iso)
      parsedCache.set(iso, at)
    }
    if (!Number.isFinite(at)) return formatPhrase(iso, now)
    const seconds = Math.max(0, Math.round((now - at) / 1000))
    let key: string
    if (seconds < 60) key = 'now'
    else {
      const minutes = Math.round(seconds / 60)
      if (minutes < 60) key = `minute:${minutes}`
      else {
        const hours = Math.round(minutes / 60)
        key = hours < 24 ? `hour:${hours}` : `day:${Math.round(hours / 24)}`
      }
    }
    let label = phraseCache.get(key)
    if (label === undefined) {
      label = formatPhrase(iso, now)
      if (phraseCache.size >= CACHE_LIMIT) phraseCache.clear()
      phraseCache.set(key, label)
    }
    return label
  }

  return { bytes, phrase }
}

export const deviceSyncFormat = createDeviceSyncFormat()

/** Whether two status snapshots are equal field by field. */
export function sameDeviceSyncStatus(previous: DeviceSyncStatus, next: DeviceSyncStatus): boolean {
  if (previous === next) return true
  if (
    previous.enabled !== next.enabled ||
    previous.state !== next.state ||
    previous.lastSyncedAt !== next.lastSyncedAt ||
    previous.refused !== next.refused ||
    previous.copyDeleted !== next.copyDeleted
  )
    return false
  return (
    sameDeviceSyncKinds(previous.kinds, next.kinds) &&
    sameDeviceSyncApproval(previous.approval, next.approval) &&
    sameDeviceSyncUsage(previous.usage, next.usage)
  )
}

export function sameDeviceSyncKinds(
  previous: DeviceSyncKinds | undefined,
  next: DeviceSyncKinds | undefined
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return (
    previous.chats === next.chats &&
    previous.agents === next.agents &&
    previous.artifacts === next.artifacts
  )
}

export function sameDeviceSyncUsage(
  previous: DeviceSyncUsage | undefined,
  next: DeviceSyncUsage | undefined
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return previous.usedBytes === next.usedBytes && previous.quotaBytes === next.quotaBytes
}

export function sameDeviceSyncApproval(
  previous: DeviceSyncApproval | undefined,
  next: DeviceSyncApproval | undefined
): boolean {
  if (previous === next) return true
  if (!previous || !next) return false
  return previous.fingerprint === next.fingerprint && previous.expiresAt === next.expiresAt
}

export function sameDeviceSyncBadge(previous: DeviceSyncBadge, next: DeviceSyncBadge): boolean {
  return (
    previous === next ||
    (previous.label === next.label &&
      previous.variant === next.variant &&
      Boolean(previous.busy) === Boolean(next.busy))
  )
}

const BADGE_OFF: DeviceSyncBadge = Object.freeze({ label: 'Off', variant: 'secondary' })
const BADGE_UNAVAILABLE: DeviceSyncBadge = Object.freeze({
  label: 'Not running',
  variant: 'secondary',
})
const BADGE_SYNCING: DeviceSyncBadge = Object.freeze({
  label: 'Syncing',
  variant: 'info',
  busy: true,
})
const BADGE_PAUSED: DeviceSyncBadge = Object.freeze({ label: 'Paused', variant: 'warning' })
const BADGE_APPROVAL: DeviceSyncBadge = Object.freeze({
  label: 'Needs approval',
  variant: 'warning',
})
const BADGE_STORAGE_FULL: DeviceSyncBadge = Object.freeze({
  label: 'Storage full',
  variant: 'destructive',
})
const BADGE_OFFLINE: DeviceSyncBadge = Object.freeze({ label: 'Offline', variant: 'secondary' })
const BADGE_FAILED: DeviceSyncBadge = Object.freeze({
  label: 'Not synced',
  variant: 'destructive',
})
const BADGE_SYNCED: DeviceSyncBadge = Object.freeze({ label: 'Up to date', variant: 'success' })
const BADGE_REFUSED: DeviceSyncBadge = Object.freeze({
  label: 'Not all synced',
  variant: 'warning',
})

/** The badge on the status row: one word or two for where sync stands. */
export function deviceSyncBadge(
  status: DeviceSyncStatus,
  format: DeviceSyncFormat = deviceSyncFormat
): DeviceSyncBadge {
  switch (status.state) {
    case 'off':
      return BADGE_OFF
    case 'unavailable':
      return BADGE_UNAVAILABLE
    case 'starting':
    case 'syncing':
      return BADGE_SYNCING
    case 'waiting_for_key':
      return BADGE_PAUSED
    case 'waiting_for_approval':
      return BADGE_APPROVAL
    case 'storage_full': {
      const usage = status.usage
      if (!usage) return BADGE_STORAGE_FULL
      return {
        label: `${format.bytes(usage.usedBytes)} of ${format.bytes(usage.quotaBytes)}`,
        variant: 'destructive',
      }
    }
    case 'offline':
      return BADGE_OFFLINE
    case 'failed':
      return BADGE_FAILED
    case 'synced':
      return status.refused ? BADGE_REFUSED : BADGE_SYNCED
  }
}

export type DeviceSyncUsageView = Readonly<{
  progressValue: number
  progressMax: number
  valueLabel: string
}>

/** Storage figures, their clamped progress bounds and formatted labels, computed once per usage. */
export function deviceSyncUsageView(
  usage: DeviceSyncUsage,
  format: DeviceSyncFormat = deviceSyncFormat
): DeviceSyncUsageView {
  const usedLabel = format.bytes(usage.usedBytes)
  const quotaLabel = format.bytes(usage.quotaBytes)
  return {
    progressValue: Math.min(usage.usedBytes, usage.quotaBytes),
    progressMax: Math.max(usage.quotaBytes, 1),
    valueLabel: `${usedLabel} of ${quotaLabel} used`,
  }
}
