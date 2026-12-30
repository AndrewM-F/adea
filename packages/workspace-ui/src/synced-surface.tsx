// Agent view's Synced section (adea-ai/adea#1867): the files, artifacts and session history the
// encrypted sync log holds, opened here from sealed copies. Nothing in the copy names a key,
// cipher or keyring. The surface reads the log, not any machine, so it works with every machine off.
import type { RelayMachine } from '@adea-ai/api-client/relay-machines'
import type {
  SyncedContent,
  SyncedItem,
  SyncedKind,
  SyncedLibrary,
  SyncedSnapshot,
} from '@adea-ai/api-client/synced-library'
import {
  createNoticeToast,
  dismissNotice,
  notify,
  type NotifyTone,
} from '@adea-ai/app-ui/lib/notify'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyState,
} from '@adea-ai/ui/components/ui/empty'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@adea-ai/ui/components/ui/card'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Download, LockKeyhole, RefreshCw } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { formatSyncBytes } from './device-sync-format'
import { keyedRows } from './keyed-rows'
import { settingsSectionHash } from './settings-section'
import { SyncedUnavailableError } from './synced-bridge'
import {
  shownSyncedTabs,
  syncedAuthorLabel,
  syncedAuthorLabeler,
  syncedDeviceRows,
  syncedDownloadName,
  syncedEmptyCopy,
  syncedAgo,
  syncedFailure,
  syncedFailureCopy,
  syncedIsStale,
  syncedReadAgo,
  syncedSessionOwner,
  syncedItemsByKind,
  syncedNotice,
  syncedStorage,
  syncedUnavailableCopy,
  syncedWhen,
  type SyncedFailure,
  type SyncedPresence,
} from './synced-model'
import type { SyncedUnavailableReason } from './platform'
import { WorkspaceEmpty } from './workspace-states'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

/** How often an open Synced section reads the log again. */
export const SYNCED_REFRESH_MS = 60_000

/** How often the header re-checks how old the list is, so "Out of date" appears on its own. */
const STALE_TICK_MS = 15_000

const PRIVACY_NOTE = 'End-to-end encrypted. ADEA can’t read it.'

/** A condition of the log said in a toast, kept until it clears when `persistent`. */
type ConditionToast = Readonly<{
  tone: NotifyTone
  title: string
  body: string
  persistent: boolean
}>

type Load =
  | Readonly<{ state: 'loading' }>
  | Readonly<{ state: 'unavailable'; reason: SyncedUnavailableReason }>
  | Readonly<{ state: 'ready'; snapshot: SyncedSnapshot; readAt: string }>
  | Readonly<{
      state: 'failed'
      failure: SyncedFailure
      snapshot?: SyncedSnapshot
      readAt?: string
    }>

type Opened =
  | Readonly<{ state: 'opening' }>
  | Readonly<{ state: 'ready'; content: SyncedContent }>
  | Readonly<{ state: 'failed' }>

const PRESENCE: Record<
  SyncedPresence,
  Readonly<{ label: string; tone: 'success' | 'neutral' | 'info' }>
> = {
  online: { label: 'Online', tone: 'success' },
  offline: { label: 'Offline', tone: 'neutral' },
  reading: { label: 'Reading', tone: 'info' },
}

/** Saves bytes under a file name, as a browser download. Never navigates to the bytes. */
function saveBytes(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(
    new Blob([bytes as BlobPart], { type: 'application/octet-stream' })
  )
  const link = document.createElement('a')
  link.href = url
  link.download = syncedDownloadName(name)
  link.rel = 'noopener'
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

function Preview(props: {
  item: SyncedItem
  from: string
  library: SyncedLibrary
  calendarDay: Date
}) {
  const [opened, setOpened] = createSignal<Opened>({ state: 'opening' })
  const [imageUrl, setImageUrl] = createSignal<string>()
  let live = 0
  let activeImageUrl: string | undefined
  const revoke = () => {
    if (activeImageUrl) URL.revokeObjectURL(activeImageUrl)
    activeImageUrl = undefined
  }
  const open = () => {
    const attempt = ++live
    revoke()
    setImageUrl(undefined)
    setOpened({ state: 'opening' })
    // The item as it is now: open runs from the effect below and from Retry.
    const { library, item } = untrack(() => ({ library: props.library, item: props.item }))
    void library.open(item).then(
      (content) => {
        if (attempt !== live) return
        if (content.kind === 'image') {
          activeImageUrl = URL.createObjectURL(
            new Blob([content.bytes as BlobPart], { type: content.contentType })
          )
          setImageUrl(activeImageUrl)
        }
        setOpened({ state: 'ready', content })
      },
      () => {
        if (attempt === live) setOpened({ state: 'failed' })
      }
    )
  }
  createEffect(() => props.item.id, open)
  onCleanup(() => {
    live += 1
    revoke()
  })
  const [downloading, setDownloading] = createSignal(false)
  const [downloadFailed, setDownloadFailed] = createSignal(false)
  createNoticeToast(() => downloadFailed() && 'Couldn’t download this item. Try again.', {
    key: 'synced-download-error',
  })
  const download = async () => {
    setDownloading(true)
    setDownloadFailed(false)
    try {
      saveBytes(props.item.name, await props.library.download(props.item))
    } catch {
      setDownloadFailed(true)
    } finally {
      setDownloading(false)
    }
  }
  return (
    <Card aria-label={`Preview of ${props.item.name}`} role="region">
      <CardHeader>
        <CardTitle class="min-w-0">
          <span class="block truncate leading-tight" title={props.item.name}>
            {props.item.name}
          </span>
        </CardTitle>
        <Text variant="caption" tone="muted">
          {formatSyncBytes(props.item.size)} ·{' '}
          {syncedWhen(props.item.modifiedAt, props.calendarDay)} · {props.from}
        </Text>
      </CardHeader>
      <CardContent>
        <div class="grid gap-3">
          {(() => {
            const current = opened()
            if (current.state === 'opening')
              return <LoadingSkeleton label="Opening this item" shape="lines" count={4} />
            if (current.state === 'failed')
              return (
                <Empty>
                  <EmptyHeader>
                    <EmptyDescription>Couldn’t open this item. Try again.</EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button type="button" variant="secondary" size="sm" onClick={open}>
                      Try again
                    </Button>
                  </EmptyContent>
                </Empty>
              )
            const content = current.content
            return (
              <>
                <Show when={content.kind === 'text' ? content : undefined}>
                  {(text) => (
                    <>
                      <pre class="max-h-96 overflow-auto rounded-md border p-3 text-sm wrap-anywhere whitespace-pre-wrap">
                        {text().text}
                      </pre>
                      <Show when={text().truncated}>
                        <Text variant="caption" tone="muted">
                          Preview truncated. Download for the rest.
                        </Text>
                      </Show>
                    </>
                  )}
                </Show>
                <Show when={content.kind === 'image' && imageUrl()}>
                  {(url) => (
                    <img
                      src={url()}
                      alt={props.item.name}
                      class="max-h-96 max-w-full self-start rounded-md border object-contain"
                    />
                  )}
                </Show>
                <Show when={content.kind === 'download'}>
                  <Text variant="caption" tone="muted">
                    No preview. Download to open.
                  </Text>
                </Show>
                <div class="flex items-center gap-3">
                  <Button type="button" disabled={downloading()} onClick={() => void download()}>
                    <Download aria-hidden="true" />
                    Download
                  </Button>
                </div>
              </>
            )
          })()}
        </div>
      </CardContent>
    </Card>
  )
}

/** Every field of a synced item is a string, number or boolean, so equal fields mean equal rows. */
function sameSyncedItem(previous: SyncedItem, next: SyncedItem): boolean {
  const keys = Object.keys(next) as (keyof SyncedItem)[]
  return (
    keys.length === Object.keys(previous).length && keys.every((key) => previous[key] === next[key])
  )
}

function ItemTable(props: {
  items: readonly SyncedItem[]
  selectedId: string | undefined
  snapshot: SyncedSnapshot
  machines: readonly RelayMachine[]
  calendarDay: Date
  onSelect: (item: SyncedItem) => void
}) {
  const authorLabel = createMemo(() => syncedAuthorLabeler(props.snapshot, props.machines))
  // A refresh reads every item afresh; keying rows by id keeps each row (and a focused button)
  // in place, and an item whose fields are unchanged updates nothing in it (no dates re-formatted).
  const itemRows = keyedRows(
    () => props.items,
    (item) => item.id,
    sameSyncedItem
  )
  return (
    <div class="overflow-x-auto rounded-lg border">
      <table class="w-full text-left text-sm">
        <thead class="text-muted-foreground">
          <tr class="border-b">
            <th scope="col" class="px-3 py-2 font-medium">
              Name
            </th>
            <th scope="col" class="px-3 py-2 font-medium">
              Size
            </th>
            <th scope="col" class="px-3 py-2 font-medium">
              Modified
            </th>
            <th scope="col" class="px-3 py-2 font-medium">
              From
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={itemRows()}>
            {({ item }) => (
              <tr
                class="border-b last:border-b-0 aria-selected:bg-muted"
                aria-selected={item().id === props.selectedId ? 'true' : 'false'}
              >
                {/* Takes the room the other columns leave and truncates, so From stays in view. */}
                <td class="w-full max-w-48 px-3 py-2">
                  <div class="flex min-w-0 flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      class="max-w-full min-w-0"
                      aria-pressed={item().id === props.selectedId ? 'true' : 'false'}
                      onClick={() => props.onSelect(item())}
                    >
                      <span class="truncate" title={item().name}>
                        {item().name}
                      </span>
                    </Button>
                    <Show when={item().conflict}>
                      <Badge variant="warning">Conflict copy</Badge>
                    </Show>
                    <Show
                      when={syncedSessionOwner(item())}
                      fallback={
                        <Show when={item().folder}>
                          <span
                            class="text-muted-foreground max-w-full truncate text-xs"
                            title={item().folder}
                          >
                            {item().folder}
                          </span>
                        </Show>
                      }
                    >
                      {(session) => (
                        <>
                          <Badge variant={session().owner === 'octy' ? 'info' : 'outline'}>
                            {session().owner === 'octy'
                              ? session().label
                              : `${session().label} · harness session`}
                          </Badge>
                          <Show when={session().startedAt}>
                            {(at) => (
                              <span class="text-muted-foreground text-xs">
                                Started {syncedWhen(at(), props.calendarDay)}
                              </span>
                            )}
                          </Show>
                        </>
                      )}
                    </Show>
                  </div>
                </td>
                <td class="px-3 py-2 whitespace-nowrap">{formatSyncBytes(item().size)}</td>
                <td class="px-3 py-2 whitespace-nowrap">
                  {syncedWhen(item().modifiedAt, props.calendarDay)}
                </td>
                <td class="px-3 py-2">
                  <span class="block max-w-40 truncate" title={authorLabel()(item())}>
                    {authorLabel()(item())}
                  </span>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}

function DevicesCard(props: {
  snapshot: SyncedSnapshot
  machines: readonly RelayMachine[]
  now: number
}) {
  const rows = createMemo(() => syncedDeviceRows(props.snapshot, props.machines))
  const storage = createMemo(() => syncedStorage(props.snapshot.usage))
  return (
    <Card>
      <CardHeader>
        <CardTitle>Machines</CardTitle>
      </CardHeader>
      <CardContent>
        <div class="grid gap-3">
          <ul class="grid gap-2">
            <For each={rows()}>
              {(row) => (
                <li class="flex items-center justify-between gap-3">
                  <div class="grid min-w-0 flex-1">
                    <span class="truncate font-medium" title={row.name}>
                      {row.name}
                      <Show when={row.manager}>
                        <span class="text-muted-foreground font-normal"> · manager</span>
                      </Show>
                    </span>
                    <span class="text-muted-foreground text-xs">
                      {row.presence === 'reading'
                        ? 'Opening synced items'
                        : syncedAgo(row.lastWriteAt, props.now)}
                    </span>
                  </div>
                  <StatusChip
                    label={PRESENCE[row.presence].label}
                    tone={PRESENCE[row.presence].tone}
                  />
                </li>
              )}
            </For>
          </ul>
          <Show when={storage()}>
            {(meter) => (
              <div class="grid gap-1">
                <Heading as="h3" size="card">
                  Storage
                </Heading>
                <Progress
                  aria-label="Sync storage used"
                  value={meter().percent}
                  maxValue={100}
                  getValueLabel={() => meter().label}
                />
                <Text variant="caption" tone="muted">
                  {meter().label}. Older versions are kept for 30 days, then removed.
                </Text>
              </div>
            )}
          </Show>
          <Text variant="caption" tone="muted">
            {PRIVACY_NOTE}
          </Text>
        </div>
      </CardContent>
    </Card>
  )
}

export type SyncedSurfaceProps = Readonly<{
  /** This session's reader of the sync log; undefined while this browser is not approved. */
  library: SyncedLibrary | undefined
  machines: readonly RelayMachine[]
  /** Set while nobody is signed in: sync needs an account, so the section offers this. */
  onSignIn?: () => void
  /** Replaces the refresh interval, for tests. */
  refreshMs?: number
  /** How old a list may get before the header says it is out of date; twice the refresh by default. */
  staleAfterMs?: number
}>

// Over a list that is still shown, the log's condition is a toast: the list keeps its place,
// and the header's chip and Refresh say how old it is and read again. Each stays until the
// condition clears. Keyed by its words, so a poll that finds the same condition says nothing new.
const conditionToast = (key: string, read: () => ConditionToast | null | undefined) => {
  const shown = createMemo(() => {
    const current = read()
    return current ? JSON.stringify(current) : ''
  })
  createEffect(shown, (text) => {
    if (!text) return dismissNotice(key)
    const current = JSON.parse(text) as ConditionToast
    notify(current.tone, current.title, {
      key,
      description: current.body,
      persistent: current.persistent,
    })
  })
  onCleanup(() => dismissNotice(key))
}

function isOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

function openSyncSettings(): void {
  window.location.hash = settingsSectionHash('device-sync')
}

export function SyncedSurface(props: SyncedSurfaceProps): JSX.Element {
  const [load, setLoad] = createSignal<Load>({ state: 'loading' })
  const [picked, setPicked] = createSignal<SyncedKind>()
  const [selectedId, setSelectedId] = createSignal<string>()
  const [refreshing, setRefreshing] = createSignal(false)
  const [online, setOnline] = createSignal(isOnline())
  const [now, setNow] = createSignal(Date.now())
  const dayStart = createMemo(() => {
    const current = new Date(now())
    return new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime()
  })
  const calendarDay = createMemo(() => new Date(dayStart()))
  let generation = 0

  const snapshot = (): SyncedSnapshot | undefined => {
    const current = load()
    return current.state === 'loading' || current.state === 'unavailable'
      ? undefined
      : current.snapshot
  }

  const readAt = (): string | undefined => {
    const current = load()
    return current.state === 'ready' || current.state === 'failed' ? current.readAt : undefined
  }

  /** Keeps the last list (and when it was read) under a failure, except when access is gone. */
  const fail = (failure: SyncedFailure) => {
    if (failure.kind === 'unauthorized') {
      // A refused key must not keep showing what it read: the list and any preview go.
      setSelectedId(undefined)
      setLoad({ state: 'failed', failure })
      return
    }
    const kept = snapshot()
    const at = readAt()
    setLoad({
      state: 'failed',
      failure,
      ...(kept ? { snapshot: kept } : {}),
      ...(at === undefined ? {} : { readAt: at }),
    })
  }

  const refresh = async () => {
    const library = props.library
    const attempt = ++generation
    if (!library) return
    setRefreshing(true)
    try {
      const next = await library.refresh()
      if (attempt === generation)
        setLoad({ state: 'ready', snapshot: next, readAt: new Date().toISOString() })
    } catch (error) {
      if (attempt !== generation) return
      if (error instanceof SyncedUnavailableError) {
        setLoad({ state: 'unavailable', reason: error.reason })
        return
      }
      fail(syncedFailure(error, isOnline()))
    } finally {
      if (attempt === generation) {
        setRefreshing(false)
        setNow(Date.now())
      }
    }
  }

  createEffect(
    () => props.library,
    () => {
      setLoad({ state: 'loading' })
      setSelectedId(undefined)
      void refresh()
    }
  )
  // Going offline is said at once, not at the next failed read; coming back reads again.
  const wentOffline = () => {
    setOnline(false)
    const current = load()
    if (
      current.state === 'ready' ||
      (current.state === 'failed' && current.failure.kind === 'error')
    )
      fail({ kind: 'offline' })
  }
  const cameOnline = () => {
    setOnline(true)
    void refresh()
  }
  onSettled(() => {
    const stopRefreshing = visibleInterval(() => {
      if (isOnline()) void refresh()
    }, props.refreshMs ?? SYNCED_REFRESH_MS)
    const stopStaleTick = visibleInterval(() => setNow(Date.now()), STALE_TICK_MS)
    if (typeof window !== 'undefined') {
      window.addEventListener('offline', wentOffline)
      window.addEventListener('online', cameOnline)
    }
    return () => {
      stopRefreshing()
      stopStaleTick()
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', wentOffline)
        window.removeEventListener('online', cameOnline)
      }
    }
  })

  const failure = (): SyncedFailure | undefined => {
    const current = load()
    return current.state === 'failed' ? current.failure : undefined
  }
  const stale = createMemo(() =>
    syncedIsStale(
      { readAt: readAt(), lastReadFailed: load().state === 'failed' },
      props.staleAfterMs ?? 2 * (props.refreshMs ?? SYNCED_REFRESH_MS),
      now()
    )
  )
  const failureNotice = createMemo(() => {
    const current = failure()
    return current ? syncedFailureCopy(current, readAt(), now()) : null
  })

  const groupedItems = createMemo(() => {
    const current = snapshot()
    return syncedItemsByKind(current ?? { items: [] })
  })
  const tabs = createMemo(() => shownSyncedTabs(groupedItems().files.length))
  // The picked tab, or the first one while nothing is picked or the picked one is gone.
  const tab = () => (tabs().find(({ kind }) => kind === picked()) ?? tabs()[0]!).kind
  const selected = createMemo(() => snapshot()?.items.find(({ id }) => id === selectedId()))
  const notice = createMemo(() => {
    const current = snapshot()
    return current ? syncedNotice(current, props.machines) : null
  })

  // Over a list that is still shown, the log's condition is a toast: the list keeps its place,
  // and the header's chip and Refresh say how old it is and read again.
  conditionToast('synced-failure', () => {
    const current = failure()
    if (!current || !snapshot()) return null
    // Without the read time: the header's chip already says how old the list is.
    const copy = syncedFailureCopy(current, undefined)
    return {
      ...copy,
      tone: current.kind === 'error' ? ('error' as const) : copy.tone,
      persistent: current.kind !== 'error',
    }
  })
  conditionToast('synced-notice', () => {
    const current = notice()
    return current ? { ...current, persistent: true } : null
  })

  return (
    <section
      class="conventional-synced @container grid grid-cols-1 content-start gap-4 p-4"
      aria-labelledby="synced-title"
    >
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="grid gap-1">
          <Heading as="h1" size="title" id="synced-title">
            Synced
          </Heading>
          <Text tone="muted">Files and history from all your machines.</Text>
        </div>
        <Show when={props.library}>
          <div class="flex items-center gap-2">
            <Show when={!refreshing() && snapshot() !== undefined}>
              <Show when={stale()} fallback={<StatusChip label="Up to date" tone="success" />}>
                <StatusChip
                  label={online() ? 'Out of date' : 'Offline'}
                  tone="warning"
                  {...(readAt() === undefined
                    ? {}
                    : { detail: `The list is from ${syncedReadAgo(readAt()!, now())}.` })}
                />
              </Show>
            </Show>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={refreshing() || !online()}
              onClick={() => void refresh()}
            >
              <RefreshCw aria-hidden="true" />
              Refresh
            </Button>
          </div>
        </Show>
      </header>

      <Show
        when={props.library}
        fallback={
          <EmptyState
            title="Browser not approved yet"
            detail="Approve this browser on another of your machines."
            headingLevel={2}
            icon={<LockKeyhole aria-hidden="true" />}
          />
        }
      >
        <Show
          when={(() => {
            const current = load()
            return current.state === 'unavailable' ? current : undefined
          })()}
        >
          {(current) => (
            // Sync is off, signed out or starting: nothing to list, so the section says why in place.
            // Off, only the Sync settings change that: reading again finds it off again.
            <EmptyState
              data-synced-unavailable=""
              headingLevel={2}
              announceAs="status"
              {...(props.onSignIn
                ? {
                    title: 'Sign in to sync',
                    detail: 'Synced files and history need an ADEA account.',
                    action: () => props.onSignIn?.(),
                    actionLabel: 'Sign in',
                  }
                : {
                    title: syncedUnavailableCopy(current().reason).title,
                    detail: syncedUnavailableCopy(current().reason).body,
                    ...(current().reason === 'off'
                      ? { action: openSyncSettings, actionLabel: 'Open settings' }
                      : { action: () => void refresh(), actionLabel: 'Try again' }),
                  })}
            />
          )}
        </Show>
        <Show when={snapshot() ? undefined : failureNotice()}>
          {(note) => (
            // A failed read with no list to keep: the section says why in place.
            <EmptyState
              title={note().title}
              detail={note().body}
              headingLevel={2}
              announceAs="status"
              {...(failure()?.kind === 'unauthorized'
                ? { icon: <LockKeyhole aria-hidden="true" /> }
                : {})}
              {...(failure()?.kind !== 'offline' && failure()?.kind !== 'unauthorized'
                ? { action: () => void refresh(), actionLabel: 'Try again' }
                : {})}
            />
          )}
        </Show>
        <Show
          when={snapshot()}
          fallback={
            <Show when={load().state === 'loading'}>
              <LoadingSkeleton label="Opening synced items" count={4} />
            </Show>
          }
        >
          {(current) => (
            <>
              <div class="grid grid-cols-1 items-start gap-4 @4xl:grid-cols-3">
                <div class="grid min-w-0 grid-cols-1 gap-4 @4xl:col-span-2">
                  <Tabs
                    value={tab()}
                    onChange={(value) => {
                      setPicked(value as SyncedKind)
                      setSelectedId(undefined)
                    }}
                  >
                    <TabsList aria-label="Synced items" class="max-w-full flex-wrap">
                      <For each={tabs()}>
                        {(entry) => (
                          <TabsTrigger value={entry.kind}>
                            {entry.label}
                            <span class="text-muted-foreground ml-1.5">
                              {/* A string: Solid 2 inserts a lone number as `textContent`, and
                                  some DOMs (happy-dom) drop a 0 written that way. */}
                              {String(groupedItems()[entry.kind].length)}
                            </span>
                          </TabsTrigger>
                        )}
                      </For>
                    </TabsList>
                    <For each={tabs()}>
                      {(entry) => (
                        <TabsContent value={entry.kind}>
                          {(() => {
                            const items = () => groupedItems()[entry.kind]
                            return (
                              <Show
                                when={items().length > 0}
                                fallback={
                                  <WorkspaceEmpty
                                    title={syncedEmptyCopy(entry.kind).title}
                                    detail={syncedEmptyCopy(entry.kind).body}
                                  />
                                }
                              >
                                <ItemTable
                                  items={items()}
                                  selectedId={selectedId()}
                                  snapshot={current()}
                                  machines={props.machines}
                                  calendarDay={calendarDay()}
                                  onSelect={(item) => setSelectedId(item.id)}
                                />
                              </Show>
                            )
                          })()}
                        </TabsContent>
                      )}
                    </For>
                  </Tabs>
                  <Show when={selected()}>
                    {(item) => (
                      <Show when={props.library}>
                        {(library) => (
                          <Preview
                            item={item()}
                            library={library()}
                            from={syncedAuthorLabel(item(), current(), props.machines)}
                            calendarDay={calendarDay()}
                          />
                        )}
                      </Show>
                    )}
                  </Show>
                </div>
                <DevicesCard snapshot={current()} machines={props.machines} now={now()} />
              </div>
            </>
          )}
        </Show>
      </Show>
    </section>
  )
}
