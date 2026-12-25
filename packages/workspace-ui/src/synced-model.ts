// What Agent view's Synced section says, kept apart from the view so the copy and the choices
// behind it are tested without a DOM (adea-ai/adea#1867). No key, cipher or keyring words here.
import type { SyncedItem, SyncedKind, SyncedSnapshot } from '@adea-ai/api-client/synced-library'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import { zonedDateFormat } from '@adea-ai/workspace-nav/model'

import { formatSyncBytes, lastSyncedPhrase } from './device-sync-format'
import type { SyncedUnavailableReason } from './platform'

export const SYNCED_TABS: ReadonlyArray<Readonly<{ kind: SyncedKind; label: string }>> = [
  { kind: 'files', label: 'Files' },
  { kind: 'artifacts', label: 'Artifacts' },
  { kind: 'sessions', label: 'Session history' },
]

/** The tabs to show: Files only while a file is left from the folder earlier versions synced. */
export function shownSyncedTabs(files: number): typeof SYNCED_TABS {
  return files > 0 ? SYNCED_TABS : SYNCED_TABS.filter(({ kind }) => kind !== 'files')
}

export type SyncedPresence = 'online' | 'offline' | 'reading'

export type SyncedDeviceRow = Readonly<{
  id: string
  name: string
  /** Whether it manages the workspace's devices. */
  manager: boolean
  presence: SyncedPresence
  /** ISO time this author last wrote to the log, when it has. */
  lastWriteAt?: string
}>

function startOfDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/** "Today, 09:12", "Yesterday", "Oct 30": the day first, the time only for today. */
export function syncedWhen(iso: string, now: Date = new Date()): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const days = Math.round((startOfDay(now) - startOfDay(at)) / 86_400_000)
  if (days === 0)
    return `Today, ${zonedDateFormat('synced-time', 'en', { hour: '2-digit', minute: '2-digit', hour12: false }).format(at)}`
  if (days === 1) return 'Yesterday'
  const sameYear = at.getFullYear() === now.getFullYear()
  return zonedDateFormat(sameYear ? 'synced-day' : 'synced-day-year', 'en', {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  }).format(at)
}

/** "Last synced 2 minutes ago", or that nothing has synced from a device yet. */
export function syncedAgo(iso: string | undefined, now: number = Date.now()): string {
  return lastSyncedPhrase(iso, now).replace(/\.$/, '') || 'Nothing synced yet'
}

export function syncedItemsByKind(
  snapshot: Pick<SyncedSnapshot, 'items'>
): Record<SyncedKind, SyncedItem[]> {
  const groups: Record<SyncedKind, SyncedItem[]> = { files: [], artifacts: [], sessions: [] }
  for (const item of snapshot.items) {
    const kind = item.kind
    if (kind === 'files' || kind === 'artifacts' || kind === 'sessions') groups[kind].push(item)
  }
  return groups
}

/**
 * Who wrote an item, in the words on screen: this browser, a machine by its name, or, when the
 * keyring names no machine for the key, another device. A name is never made up.
 */
export function syncedAuthorLabel(
  item: Pick<SyncedItem, 'authorKeyId'>,
  snapshot: Pick<SyncedSnapshot, 'authors' | 'selfKeyId'>,
  machines: readonly Pick<RelayMachine, 'deviceId' | 'name'>[]
): string {
  return authorLabel(item, snapshot, (id) => machines.find(({ deviceId }) => deviceId === id))
}

function authorLabel(
  item: Pick<SyncedItem, 'authorKeyId'>,
  snapshot: Pick<SyncedSnapshot, 'authors' | 'selfKeyId'>,
  machineById: (id: string) => Pick<RelayMachine, 'name'> | undefined
): string {
  if (snapshot.selfKeyId !== undefined && item.authorKeyId === snapshot.selfKeyId)
    return 'This browser'
  const author = snapshot.authors[item.authorKeyId]
  if (author?.kind === 'session') return 'Another browser'
  const machine = author?.deviceId === undefined ? undefined : machineById(author.deviceId)
  return machine?.name ?? 'Another machine'
}

/** Build once for a table so each row does not scan the machine list. */
export function syncedAuthorLabeler(
  snapshot: Pick<SyncedSnapshot, 'authors' | 'selfKeyId'>,
  machines: readonly Pick<RelayMachine, 'deviceId' | 'name'>[]
): (item: Pick<SyncedItem, 'authorKeyId'>) => string {
  const byId = new Map<string, Pick<RelayMachine, 'name'>>()
  for (const machine of machines) {
    const id = machine.deviceId
    if (!byId.has(id)) byId.set(id, machine)
  }
  return (item) => authorLabel(item, snapshot, (id) => byId.get(id))
}

/**
 * The Devices card: every machine the workspace has, its presence from the relay, and when it
 * last wrote to the log; then this browser. A machine that is revoked is not listed.
 */
export function syncedDeviceRows(
  snapshot: Pick<SyncedSnapshot, 'authors' | 'lastWrite' | 'selfKeyId'>,
  machines: readonly RelayMachine[]
): SyncedDeviceRow[] {
  const visibleMachines = machines.filter((machine) => machine.state !== 'revoked')
  const lastWrites = new Map<string, string>()
  if (visibleMachines.length > 0) {
    const visibleIds = new Set(visibleMachines.map((machine) => machine.deviceId))
    for (const [keyId, author] of Object.entries(snapshot.authors)) {
      const deviceId = author.deviceId
      if (deviceId === undefined || !visibleIds.has(deviceId)) continue
      const at = snapshot.lastWrite[keyId]
      if (at === undefined) continue
      const latest = lastWrites.get(deviceId)
      if (latest === undefined || Date.parse(at) > Date.parse(latest)) lastWrites.set(deviceId, at)
    }
  }
  const rows: SyncedDeviceRow[] = visibleMachines.map((machine) => {
    const lastWriteAt = lastWrites.get(machine.deviceId)
    const presence: SyncedPresence = machine.state === 'online' ? 'online' : 'offline'
    return {
      id: machine.deviceId,
      name: machine.name,
      manager: machine.manager,
      presence,
      ...(lastWriteAt === undefined ? {} : { lastWriteAt }),
    }
  })
  rows.push({ id: 'this-browser', name: 'This browser', manager: false, presence: 'reading' })
  return rows
}

export type SyncedNotice = Readonly<{
  tone: 'info' | 'warning'
  title: string
  body: string
}>

/**
 * The line above the list. It is about the log, not about any machine's connection: while every
 * machine is off the items still open, and that is the one thing the person needs to hear.
 */
export function syncedNotice(
  snapshot: Pick<SyncedSnapshot, 'waitingForKey'>,
  machines: readonly Pick<RelayMachine, 'state'>[]
): SyncedNotice | null {
  if (snapshot.waitingForKey)
    return {
      tone: 'warning',
      title: 'Waiting for the newest key',
      body: 'Paused until a machine that manages this workspace shares the newest key.',
    }
  const live = machines.filter(({ state }) => state !== 'revoked')
  if (live.length > 0 && live.every(({ state }) => state === 'offline'))
    return {
      tone: 'info',
      title: 'Every machine is offline',
      body: 'All machines offline. Items still open.',
    }
  return null
}

export function syncedEmptyCopy(kind: SyncedKind): Readonly<{ title: string; body: string }> {
  switch (kind) {
    case 'files':
      return {
        title: 'No files yet',
        body: 'Synced files show up here.',
      }
    case 'artifacts':
      return {
        title: 'No artifacts yet',
        body: 'Saved artifacts show up here.',
      }
    case 'sessions':
      return {
        title: 'No session history yet',
        body: 'Finished conversations show up here.',
      }
  }
}

/** The storage meter's fill, 0 to 100, and its sentence: "2.4 GB of 10 GB used". */
export function syncedStorage(usage: SyncedSnapshot['usage']): {
  percent: number
  label: string
} | null {
  if (!usage || usage.quotaBytes <= 0) return null
  return {
    percent: Math.min(100, Math.max(0, Math.round((usage.usedBytes / usage.quotaBytes) * 100))),
    label: `${formatSyncBytes(usage.usedBytes)} of ${formatSyncBytes(usage.quotaBytes)} used`,
  }
}

/** A file name the browser saves under: no folders, no characters a file system refuses. */
export function syncedDownloadName(name: string): string {
  const cleaned = [...name]
    .map((char) => (char.charCodeAt(0) < 32 || '/\\:*?"<>|'.includes(char) ? '_' : char))
    .join('')
    .trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'download' : cleaned
}

/** What the section says while this machine cannot read the log: sync is off, signed out or still starting. */
export function syncedUnavailableCopy(reason: SyncedUnavailableReason): SyncedNotice {
  if (reason === 'signed_out')
    return {
      tone: 'info',
      title: 'Sign in to sync',
      body: 'Sign in from Settings to start syncing.',
    }
  return reason === 'off'
    ? {
        tone: 'info',
        title: 'Sync is off',
        body: 'Turn on Cloud sync in Settings.',
      }
    : {
        tone: 'info',
        title: 'Sync is starting',
        body: 'Sync is starting. Try again in a moment.',
      }
}

/**
 * Why a read of the log failed, in the terms the section shows (adea-ai/adea#1867):
 * - `offline`: this browser or machine has no network, so nothing new can be read.
 * - `unauthorized`: Adea refused this browser's or machine's key. `revoked` is for good (its
 *   access was removed); `approval` means it is not approved yet; `signin` may pass after signing
 *   in again.
 * - `error`: anything else, which a retry may fix.
 * Errors cross the desktop bridge as plain messages, so a `SYNC_*` code is read from the message
 * as well as from a `code` field; an HTTP status is read only when the error carries one.
 */
export type SyncedFailure =
  | Readonly<{ kind: 'offline' }>
  | Readonly<{ kind: 'unauthorized'; why: 'revoked' | 'approval' | 'signin' }>
  | Readonly<{ kind: 'error' }>

const UNAUTHORIZED_CODES: Readonly<Record<string, 'revoked' | 'approval' | 'signin'>> = {
  SYNC_AUTHOR_REVOKED: 'revoked',
  SYNC_AUTHOR_MISMATCH: 'revoked',
  SYNC_AUTHOR_UNKNOWN: 'approval',
  SYNC_SIGNATURE_INVALID: 'signin',
}

export function syncedFailure(error: unknown, online: boolean = true): SyncedFailure {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown
    status?: unknown
    message?: unknown
  }
  const named = [fields.code, fields.message].filter(
    (value): value is string => typeof value === 'string'
  )
  const code = named.map((value) => /SYNC_[A-Z_]+/.exec(value)?.[0]).find(Boolean)
  const why = code === undefined ? undefined : UNAUTHORIZED_CODES[code]
  if (why) return { kind: 'unauthorized', why }
  // A bare status counts only from Adea itself: the object store answers 403 for an expired
  // upload or download link, which carries its own SYNC_STORAGE_FAILED code and is retried.
  if (code === undefined || code === 'SYNC_UNAVAILABLE') {
    if (fields.status === 403) return { kind: 'unauthorized', why: 'revoked' }
    if (fields.status === 401) return { kind: 'unauthorized', why: 'signin' }
  }
  if (!online) return { kind: 'offline' }
  return { kind: 'error' }
}

/** What the section says for a failed read; `readAt` is when the list below was last read. */
export function syncedFailureCopy(
  failure: SyncedFailure,
  readAt: string | undefined,
  now: number = Date.now()
): SyncedNotice {
  const shown =
    readAt === undefined
      ? ''
      : ` The list below is from ${syncedReadAgo(readAt, now)}; opening an item needs a connection.`
  switch (failure.kind) {
    case 'offline':
      return {
        tone: 'warning',
        title: 'You’re offline',
        body: `New synced items appear when you’re back online.${shown}`,
      }
    case 'unauthorized':
      if (failure.why === 'approval')
        return {
          tone: 'warning',
          title: 'Not approved yet',
          body: 'Approve this computer on another of your machines.',
        }
      if (failure.why === 'signin')
        return {
          tone: 'warning',
          title: 'Sign in again',
          body: 'Sign in again to open synced items.',
        }
      return {
        tone: 'warning',
        title: 'Access removed',
        body: 'Access removed. Approve this computer again on another of your machines.',
      }
    case 'error':
      return {
        tone: 'warning',
        title: 'Could not read the log',
        body: `Couldn’t load synced items. Try again.${shown}`,
      }
  }
}

/** "the last read 3 minutes ago", for saying how old a list is. */
export function syncedReadAgo(readAt: string, now: number = Date.now()): string {
  const phrase = lastSyncedPhrase(readAt, now).replace(/\.$/, '')
  return phrase === '' ? 'an earlier read' : phrase.replace(/^Last synced/, 'a read')
}

/**
 * A list counts as stale once a read failed after it, or once it is older than `staleAfterMs`
 * (a hidden tab or a sleeping laptop skips the timer). Stale items still open; the header says
 * how old they are instead of "Up to date".
 */
export function syncedIsStale(
  input: Readonly<{ readAt: string | undefined; lastReadFailed: boolean }>,
  staleAfterMs: number,
  now: number = Date.now()
): boolean {
  if (input.readAt === undefined) return false
  if (input.lastReadFailed) return true
  const at = Date.parse(input.readAt)
  return !Number.isFinite(at) || now - at > staleAfterMs
}

/**
 * Who a synced session belongs to, read from the folder the desktop files its parts under
 * (apps/desktop/shell/src/pi-device/sync: `sessions.ts` writes "Octy lead|Octy child job <stamp>
 * <id>", `roam-sessions.ts` "Octy chat <stamp> <id>", `harness-sessions.ts` writes
 * "<harness name> [<stamp>] <id>"). Octy's own sessions are Pi's; anything else is a harness's (Claude Code, Codex, OpenCode...) history, shown as that
 * harness's and never as Octy's. `title` is what the row shows: the owner and its start time.
 */
export type SyncedSessionOwner = Readonly<{
  owner: 'octy' | 'harness'
  /** "Octy lead", "Octy child job", "Octy chat", or the harness's display name. */
  label: string
  /** The session's start, as the folder recorded it, when it did. */
  startedAt?: string
}>

const SESSION_FOLDER = /^(.+?)(?: (\d{4}-\d{2}-\d{2}) (\d{2})(\d{2})Z)? (\S{1,6})$/
const OCTY_LABELS = new Set(['Octy lead', 'Octy child job', 'Octy chat'])

export function syncedSessionOwner(
  item: Pick<SyncedItem, 'kind' | 'folder'>
): SyncedSessionOwner | undefined {
  if (item.kind !== 'sessions' || item.folder === undefined) return undefined
  // A session's parts live one level down; only the top folder names the session.
  const top = item.folder.split('/')[0] ?? item.folder
  const match = SESSION_FOLDER.exec(top)
  if (!match) return undefined
  const label = match[1]!.trim()
  if (label === '') return undefined
  const startedAt =
    match[2] === undefined ? undefined : `${match[2]}T${match[3]}:${match[4]}:00.000Z`
  return {
    owner: OCTY_LABELS.has(label) ? 'octy' : 'harness',
    label,
    ...(startedAt === undefined ? {} : { startedAt }),
  }
}
