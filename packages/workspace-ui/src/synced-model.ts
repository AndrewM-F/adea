// What Agent view's Synced section says, kept apart from the view so the copy and the choices
// behind it are tested without a DOM (adea-ai/adea#1867). No key, cipher or keyring words here.
import type { SyncedItem, SyncedKind, SyncedSnapshot } from '@adea-ai/api-client/synced-library'
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'

import { formatSyncBytes, lastSyncedPhrase } from './device-sync-settings'

export const SYNCED_TABS: ReadonlyArray<Readonly<{ kind: SyncedKind; label: string }>> = [
  { kind: 'files', label: 'Files' },
  { kind: 'artifacts', label: 'Artifacts' },
  { kind: 'sessions', label: 'Session history' },
]

export type SyncedPresence = 'online' | 'offline' | 'reading'

export type SyncedDeviceRow = Readonly<{
  id: string
  name: string
  main: boolean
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
    return `Today, ${at.toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false })}`
  if (days === 1) return 'Yesterday'
  return at.toLocaleDateString('en', {
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
}

/** "Last synced 2 minutes ago", or that nothing has synced from a device yet. */
export function syncedAgo(iso: string | undefined, now: number = Date.now()): string {
  return lastSyncedPhrase(iso, now).replace(/\.$/, '') || 'Nothing synced yet'
}

export function syncedCounts(snapshot: Pick<SyncedSnapshot, 'items'>): Record<SyncedKind, number> {
  const counts: Record<SyncedKind, number> = { files: 0, artifacts: 0, sessions: 0 }
  for (const item of snapshot.items) counts[item.kind] += 1
  return counts
}

export function syncedItemsFor(
  snapshot: Pick<SyncedSnapshot, 'items'>,
  kind: SyncedKind
): readonly SyncedItem[] {
  return snapshot.items.filter((item) => item.kind === kind)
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
  if (snapshot.selfKeyId !== undefined && item.authorKeyId === snapshot.selfKeyId)
    return 'This browser'
  const author = snapshot.authors[item.authorKeyId]
  if (author?.kind === 'session') return 'Another browser'
  const machine =
    author?.deviceId === undefined
      ? undefined
      : machines.find(({ deviceId }) => deviceId === author.deviceId)
  return machine?.name ?? 'Another device'
}

/**
 * The Devices card: every machine the workspace has, its presence from the relay, and when it
 * last wrote to the log; then this browser. A machine that is revoked is not listed.
 */
export function syncedDeviceRows(
  snapshot: Pick<SyncedSnapshot, 'authors' | 'lastWrite' | 'selfKeyId'>,
  machines: readonly RelayMachine[]
): SyncedDeviceRow[] {
  const lastWriteOf = (deviceId: string): string | undefined => {
    let latest: string | undefined
    for (const [keyId, author] of Object.entries(snapshot.authors)) {
      const at = snapshot.lastWrite[keyId]
      if (author.deviceId !== deviceId || at === undefined) continue
      if (latest === undefined || Date.parse(at) > Date.parse(latest)) latest = at
    }
    return latest
  }
  const rows: SyncedDeviceRow[] = machines
    .filter((machine) => machine.state !== 'revoked')
    .map((machine) => {
      const lastWriteAt = lastWriteOf(machine.deviceId)
      const presence: SyncedPresence = machine.state === 'online' ? 'online' : 'offline'
      return {
        id: machine.deviceId,
        name: machine.name,
        main: machine.primary,
        presence,
        ...(lastWriteAt === undefined ? {} : { lastWriteAt }),
      }
    })
    .toSorted((left, right) => Number(right.main) - Number(left.main))
  rows.push({ id: 'this-browser', name: 'This browser', main: false, presence: 'reading' })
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
      title: 'Waiting for a key from the main machine',
      body: 'Paused. Your main machine hasn’t shared the key for newer items yet. Items from before it still open.',
    }
  const live = machines.filter(({ state }) => state !== 'revoked')
  if (live.length > 0 && live.every(({ state }) => state === 'offline'))
    return {
      tone: 'info',
      title: 'Every machine is offline',
      body: 'Every machine is offline. Everything below still opens here.',
    }
  return null
}

export function syncedEmptyCopy(kind: SyncedKind): Readonly<{ title: string; body: string }> {
  switch (kind) {
    case 'files':
      return {
        title: 'No files yet',
        body: 'Put a file in your synced folder on a computer, or add one here, and it appears on all your devices.',
      }
    case 'artifacts':
      return {
        title: 'No artifacts yet',
        body: 'Artifacts your agents make on your machines show up here once they are saved.',
      }
    case 'sessions':
      return {
        title: 'No session history yet',
        body: 'Conversations your agents run on your machines show up here once they finish.',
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

/** What the section says while this machine cannot read the log: sync is off, or still starting. */
export function syncedUnavailableCopy(reason: 'off' | 'starting'): SyncedNotice {
  return reason === 'off'
    ? {
        tone: 'info',
        title: 'Device sync is off',
        body: 'Turn on Device sync in Settings to open synced items here. They stay end-to-end encrypted.',
      }
    : {
        tone: 'info',
        title: 'Device sync is starting',
        body: 'Synced items open here as soon as this machine finishes starting sync. Try again in a moment.',
      }
}
