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
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@adea-ai/ui/components/ui/card'
import { Progress } from '@adea-ai/ui/components/ui/progress'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'
import { Download, LockKeyhole, RefreshCw } from 'lucide-solid'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from 'solid-js'

import { formatSyncBytes } from './device-sync-settings'
import { SyncedUnavailableError } from './synced-bridge'
import {
  SYNCED_TABS,
  syncedAuthorLabel,
  syncedCounts,
  syncedDeviceRows,
  syncedDownloadName,
  syncedEmptyCopy,
  syncedAgo,
  syncedItemsFor,
  syncedNotice,
  syncedStorage,
  syncedUnavailableCopy,
  syncedWhen,
  type SyncedPresence,
} from './synced-model'
import { WorkspaceEmpty, WorkspaceSkeleton } from './workspace-states'

/** How often an open Synced section reads the log again. */
export const SYNCED_REFRESH_MS = 30_000

const PRIVACY_NOTE =
  'Adea stores only encrypted copies. It never sees file names, contents or history, and can’t open them.'

type Load =
  | Readonly<{ state: 'loading' }>
  | Readonly<{ state: 'unavailable'; reason: 'off' | 'starting' }>
  | Readonly<{ state: 'ready'; snapshot: SyncedSnapshot }>
  | Readonly<{ state: 'failed'; snapshot?: SyncedSnapshot }>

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

function Preview(props: { item: SyncedItem; from: string; library: SyncedLibrary }) {
  const [opened, setOpened] = createSignal<Opened>({ state: 'opening' })
  const [imageUrl, setImageUrl] = createSignal<string>()
  let live = 0
  const revoke = () => {
    const url = imageUrl()
    if (url) URL.revokeObjectURL(url)
    setImageUrl(undefined)
  }
  const open = () => {
    const attempt = ++live
    revoke()
    setOpened({ state: 'opening' })
    void props.library.open(props.item).then(
      (content) => {
        if (attempt !== live) return
        if (content.kind === 'image')
          setImageUrl(
            URL.createObjectURL(
              new Blob([content.bytes as BlobPart], { type: content.contentType })
            )
          )
        setOpened({ state: 'ready', content })
      },
      () => {
        if (attempt === live) setOpened({ state: 'failed' })
      }
    )
  }
  createEffect(on(() => props.item.id, open))
  onCleanup(() => {
    live += 1
    revoke()
  })
  const [downloading, setDownloading] = createSignal(false)
  const [downloadFailed, setDownloadFailed] = createSignal(false)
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
        <CardTitle>{props.item.name}</CardTitle>
        <Text variant="caption" tone="muted">
          {formatSyncBytes(props.item.size)} · {syncedWhen(props.item.modifiedAt)} · {props.from}
        </Text>
      </CardHeader>
      <CardContent>
        <div class="grid gap-3">
          {(() => {
            const current = opened()
            if (current.state === 'opening') return <WorkspaceSkeleton label="Opening this item" />
            if (current.state === 'failed')
              return (
                <Alert variant="destructive">
                  <AlertDescription>
                    This item couldn’t be opened. Check your connection and try again.
                  </AlertDescription>
                  <AlertAction>
                    <Button type="button" variant="secondary" size="sm" onClick={open}>
                      Try again
                    </Button>
                  </AlertAction>
                </Alert>
              )
            const content = current.content
            return (
              <>
                <Show when={content.kind === 'text' ? content : undefined}>
                  {(text) => (
                    <>
                      <pre class="max-h-96 overflow-auto rounded-md border p-3 text-sm whitespace-pre-wrap">
                        {text().text}
                      </pre>
                      <Show when={text().truncated}>
                        <Text variant="caption" tone="muted">
                          Showing the start of this file. Download it to read the rest.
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
                    This kind of file can’t be previewed. Download it to open it.
                  </Text>
                </Show>
                <div class="flex items-center gap-3">
                  <Button type="button" disabled={downloading()} onClick={() => void download()}>
                    <Download aria-hidden="true" />
                    Download
                  </Button>
                  <Show when={downloadFailed()}>
                    <Text variant="caption" role="alert">
                      Couldn’t download this item. Try again.
                    </Text>
                  </Show>
                </div>
              </>
            )
          })()}
        </div>
      </CardContent>
    </Card>
  )
}

function ItemTable(props: {
  items: readonly SyncedItem[]
  selectedId: string | undefined
  snapshot: SyncedSnapshot
  machines: readonly RelayMachine[]
  onSelect: (item: SyncedItem) => void
}) {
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
          <For each={props.items}>
            {(item) => (
              <tr
                class="border-b last:border-b-0 aria-selected:bg-muted"
                aria-selected={item.id === props.selectedId}
              >
                <td class="px-3 py-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      aria-pressed={item.id === props.selectedId}
                      onClick={() => props.onSelect(item)}
                    >
                      {item.name}
                    </Button>
                    <Show when={item.conflict}>
                      <Badge variant="warning">Conflict copy</Badge>
                    </Show>
                    <Show when={item.folder}>
                      <span class="text-muted-foreground text-xs">{item.folder}</span>
                    </Show>
                  </div>
                </td>
                <td class="px-3 py-2">{formatSyncBytes(item.size)}</td>
                <td class="px-3 py-2">{syncedWhen(item.modifiedAt)}</td>
                <td class="px-3 py-2">{syncedAuthorLabel(item, props.snapshot, props.machines)}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </div>
  )
}

function DevicesCard(props: { snapshot: SyncedSnapshot; machines: readonly RelayMachine[] }) {
  const rows = createMemo(() => syncedDeviceRows(props.snapshot, props.machines))
  const storage = createMemo(() => syncedStorage(props.snapshot.usage))
  return (
    <Card>
      <CardHeader>
        <CardTitle>Devices</CardTitle>
      </CardHeader>
      <CardContent>
        <div class="grid gap-3">
          <ul class="grid gap-2">
            <For each={rows()}>
              {(row) => (
                <li class="flex items-center justify-between gap-3">
                  <div class="grid">
                    <span class="font-medium">
                      {row.name}
                      <Show when={row.main}>
                        <span class="text-muted-foreground font-normal"> (main)</span>
                      </Show>
                    </span>
                    <span class="text-muted-foreground text-xs">
                      {row.presence === 'reading'
                        ? 'Opening synced items'
                        : syncedAgo(row.lastWriteAt)}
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
          <Alert role="note" icon={<LockKeyhole aria-hidden="true" />}>
            <AlertDescription>{PRIVACY_NOTE}</AlertDescription>
          </Alert>
        </div>
      </CardContent>
    </Card>
  )
}

export type SyncedSurfaceProps = Readonly<{
  /** This session's reader of the sync log; undefined while this browser is not approved. */
  library: SyncedLibrary | undefined
  machines: readonly RelayMachine[]
  /** Replaces the refresh interval, for tests. */
  refreshMs?: number
}>

export function SyncedSurface(props: SyncedSurfaceProps): JSX.Element {
  const [load, setLoad] = createSignal<Load>({ state: 'loading' })
  const [tab, setTab] = createSignal<SyncedKind>('files')
  const [selectedId, setSelectedId] = createSignal<string>()
  const [refreshing, setRefreshing] = createSignal(false)
  let generation = 0

  const snapshot = (): SyncedSnapshot | undefined => {
    const current = load()
    return current.state === 'loading' || current.state === 'unavailable'
      ? undefined
      : current.snapshot
  }

  const refresh = async () => {
    const library = props.library
    const attempt = ++generation
    if (!library) return
    setRefreshing(true)
    try {
      const next = await library.refresh()
      if (attempt === generation) setLoad({ state: 'ready', snapshot: next })
    } catch (error) {
      if (attempt !== generation) return
      if (error instanceof SyncedUnavailableError) {
        setLoad({ state: 'unavailable', reason: error.reason })
        return
      }
      // A failed read keeps what the last one showed: the items still open.
      if (attempt === generation)
        setLoad({ state: 'failed', ...(snapshot() ? { snapshot: snapshot()! } : {}) })
    } finally {
      if (attempt === generation) setRefreshing(false)
    }
  }

  createEffect(
    on(
      () => props.library,
      () => {
        setLoad({ state: 'loading' })
        setSelectedId(undefined)
        void refresh()
      }
    )
  )
  onMount(() => {
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void refresh()
    }, props.refreshMs ?? SYNCED_REFRESH_MS)
    onCleanup(() => clearInterval(timer))
  })

  const counts = createMemo(() => {
    const current = snapshot()
    return current ? syncedCounts(current) : { files: 0, artifacts: 0, sessions: 0 }
  })
  const selected = createMemo(() => snapshot()?.items.find(({ id }) => id === selectedId()))
  const notice = createMemo(() => {
    const current = snapshot()
    return current ? syncedNotice(current, props.machines) : null
  })

  return (
    <section class="conventional-synced grid gap-4 p-4" aria-labelledby="synced-title">
      <header class="flex flex-wrap items-start justify-between gap-3">
        <div class="grid gap-1">
          <Heading as="h1" size="title" id="synced-title">
            Synced
          </Heading>
          <Text tone="muted">
            Files, artifacts and session history from all your devices. They open here even when
            every machine is off.
          </Text>
        </div>
        <Show when={props.library}>
          <div class="flex items-center gap-2">
            <Show when={load().state === 'ready' && !refreshing()}>
              <StatusChip label="Up to date" tone="success" />
            </Show>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={refreshing()}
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
          <Alert role="note" icon={<LockKeyhole aria-hidden="true" />}>
            <AlertTitle>Browser not approved yet</AlertTitle>
            <AlertDescription>
              Approve this browser on your main machine to open synced items here. They stay
              end-to-end encrypted.
            </AlertDescription>
          </Alert>
        }
      >
        <Show
          when={(() => {
            const current = load()
            return current.state === 'unavailable' ? current : undefined
          })()}
        >
          {(current) => (
            <Alert role="status" variant="info">
              <AlertTitle>{syncedUnavailableCopy(current().reason).title}</AlertTitle>
              <AlertDescription>{syncedUnavailableCopy(current().reason).body}</AlertDescription>
              <AlertAction>
                <Button type="button" variant="secondary" size="sm" onClick={() => void refresh()}>
                  Try again
                </Button>
              </AlertAction>
            </Alert>
          )}
        </Show>
        <Show when={load().state === 'failed'}>
          <Alert variant="destructive">
            <AlertTitle>Could not read the log</AlertTitle>
            <AlertDescription>
              Synced items couldn’t be read. Check your connection and try again.
            </AlertDescription>
            <AlertAction>
              <Button type="button" variant="secondary" size="sm" onClick={() => void refresh()}>
                Try again
              </Button>
            </AlertAction>
          </Alert>
        </Show>
        <Show
          when={snapshot()}
          fallback={
            <Show when={load().state === 'loading'}>
              <div role="status" aria-live="polite">
                <WorkspaceSkeleton label="Opening synced items…" />
                <span class="sr-only">Opening synced items…</span>
              </div>
            </Show>
          }
        >
          {(current) => (
            <>
              <Show when={notice()}>
                {(note) => (
                  <Alert role="status" variant={note().tone === 'warning' ? 'warning' : 'info'}>
                    <AlertTitle>{note().title}</AlertTitle>
                    <AlertDescription>{note().body}</AlertDescription>
                  </Alert>
                )}
              </Show>
              <div class="grid items-start gap-4 lg:grid-cols-3">
                <div class="grid gap-4 lg:col-span-2">
                  <Tabs
                    value={tab()}
                    onChange={(value) => {
                      setTab(value as SyncedKind)
                      setSelectedId(undefined)
                    }}
                  >
                    <TabsList aria-label="Synced items">
                      <For each={SYNCED_TABS}>
                        {(entry) => (
                          <TabsTrigger value={entry.kind}>
                            {entry.label}
                            <span class="text-muted-foreground ml-1.5">{counts()[entry.kind]}</span>
                          </TabsTrigger>
                        )}
                      </For>
                    </TabsList>
                    <For each={SYNCED_TABS}>
                      {(entry) => (
                        <TabsContent value={entry.kind}>
                          {(() => {
                            const items = () => syncedItemsFor(current(), entry.kind)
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
                          />
                        )}
                      </Show>
                    )}
                  </Show>
                </div>
                <DevicesCard snapshot={current()} machines={props.machines} />
              </div>
            </>
          )}
        </Show>
      </Show>
    </section>
  )
}
