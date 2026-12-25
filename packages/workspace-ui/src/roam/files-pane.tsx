/*
 * The files a person reaches on a Roam workspace's machines: browse, find, open, upload, download.
 * Roam checks every path again; this view only offers what the person's access allows, and shows a
 * refused or unread folder as that, never as an empty one.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { FileTypeIcon } from '@adea-ai/dev-view/file-icons'
import { type RoamConnection, RoamError } from '@adea-ai/types/roam/core'
import {
  ROAM_FOLDER_ENTRIES_MAX,
  type RoamFileEntry,
  type RoamFilesOps,
  type RoamFolder,
  type RoamMachine,
  type RoamReach,
} from '@adea-ai/types/roam/files'
import type { RoamMentionPart } from '@adea-ai/types/roam/mentions'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { ListRow } from '@adea-ai/ui/components/composites/list-row'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { formatAttachmentSize } from '@adea-ai/ui/components/ui/attachment'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { ArrowUp, Eye, EyeOff, RotateCw, Search, Upload } from '@lucide/solid'
import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  untrack,
} from 'solid-js'

import { keepFocus } from './keep-place'
import { fileErrorText, sendFile, wasCancelled, type FilesPlace } from './file-transfer'
import { RoamFileViewer } from './file-viewer'
import { roamLeft } from './left'

const PAGE = 200
const SEARCH_DELAY_MS = 150

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path
const within = (folder: string, path: string) =>
  path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`)

/** Why the machines or their files left the screen. */
const endedText = (why: unknown) =>
  why instanceof RoamError && why.code === 'forbidden'
    ? 'You no longer have access to these files.'
    : fileErrorText(why)

type Row = Readonly<{ path: string; label: string; kind: RoamFileEntry['kind']; size?: number }>
type Conflict = Readonly<{ name: string; folder: string; answer(replace: boolean): void }>

export function RoamFilesPane(props: {
  roam: RoamConnection<RoamFilesOps>
  /** The project or session whose files these are; the mapped workspace without it. */
  workspace?: string
  /** The machine to open first, when it is one of these. */
  machine?: string
  /** The folder to open first, when the person reaches it. With a machine: the folder there. */
  folder?: string
  onMention?: (part: RoamMentionPart) => void
  /** Read again each time this changes. */
  runs?: number
}) {
  const [machines, setMachines] = createSignal<readonly RoamMachine[]>()
  const [ended, setEnded] = createSignal<string>()
  /** Where the person was in these files, for as long as this window is open. */
  type Where = Readonly<{ machine: string; folder: string | undefined; open: string | undefined }>
  // An agent working elsewhere, such as a subagent, starts at its own place.
  const left = untrack(() =>
    roamLeft<Where>(['files', props.workspace, props.machine, props.folder].join(':'))
  )
  const [chosen, setChosen] = createSignal(left.get()?.machine)
  const [reach, setReach] = createSignal<RoamReach>()
  /** Undefined shows the folders a reader has, when there are several. */
  const [folder, setFolder] = createSignal<string>()
  const [listing, setListing] = createSignal<RoamFolder>()
  const [limit, setLimit] = createSignal(PAGE)
  const [hidden, setHidden] = createSignal(false)
  const [reads, setReads] = createSignal(0)
  const [query, setQuery] = createSignal('')
  const [found, setFound] = createSignal<Readonly<{ rows: readonly Row[]; partial: boolean }>>()
  const [open, setOpen] = createSignal<string>()
  const [uploading, setUploading] = createSignal<string>()
  const [conflict, setConflict] = createSignal<Conflict>()
  const [error, setError] = createSignal<string>()
  const [picker, setPicker] = createSignal<HTMLInputElement>()
  createNoticeToast(error, { key: 'roam-files-error' })
  createEffect(
    () => props.runs,
    (runs, before) => {
      if (before !== undefined && runs !== before) setReads((now) => now + 1)
    }
  )
  const uploads = new AbortController()
  onCleanup(() => uploads.abort())

  const scope = () => (props.workspace === undefined ? {} : { workspace: props.workspace })

  const roam = () => props.roam

  createEffect(
    () => ({ at: scope(), via: roam() }),
    ({ at, via }) => {
      setMachines(undefined)
      setEnded(undefined)
      return via.watch('files.machines', at, {
        onEvent: (rows) => setMachines(rows),
        onEnd: (why) => {
          setMachines([])
          setEnded(endedText(why))
        },
      })
    }
  )

  const machine = createMemo(() => {
    const all = machines() ?? []
    return (
      all.find((each) => each.machine === (chosen() ?? props.machine)) ??
      all.find((each) => each.status === 'ready') ??
      all[0]
    )
  })
  const ready = createMemo(() => {
    const now = machine()
    return now?.status === 'ready' ? now.machine : undefined
  })
  const place = createMemo((): FilesPlace | undefined => {
    const id = ready()
    return id === undefined ? undefined : { ...scope(), machine: id }
  })

  createEffect(
    () => ({
      at: place(),
      via: roam(),
      wanted: props.machine === undefined || props.machine === ready() ? props.folder : undefined,
    }),
    ({ at, via, wanted }) => {
      setReach(undefined)
      setFolder(undefined)
      setOpen(undefined)
      setQuery('')
      if (!at) return
      setEnded(undefined)
      let started = false
      return via.watch('files.reach', at, {
        onEvent(next) {
          setReach(next)
          if (started) return
          started = true
          const allowed = (path: string) =>
            next.access === 'use' || next.folders.some((each) => within(each, path))
          const was = left.get()
          const back = was?.machine === at.machine ? was : undefined
          if (back?.open !== undefined && allowed(back.open)) setOpen(back.open)
          const start = back?.folder ?? wanted
          setFolder(
            start !== undefined && allowed(start)
              ? start
              : next.access === 'use'
                ? (next.home ?? '/')
                : next.folders[0]
          )
        },
        onEnd(why) {
          // Access ended or the machine went away: nothing of it stays on screen.
          setReach(undefined)
          setFolder(undefined)
          setOpen(undefined)
          setEnded(endedText(why))
        },
      })
    }
  )

  createEffect(
    () => ({
      at: place(),
      via: roam(),
      path: folder(),
      hidden: hidden(),
      limit: limit(),
      read: reads(),
    }),
    ({ at, via, path, hidden: all, limit: most, read }) => {
      if (!at || path === undefined) {
        setListing(undefined)
        return
      }
      return via.watch(
        'files.list',
        { ...at, path, hidden: all, limit: most, ...(read > 0 ? { refresh: true } : {}) },
        {
          // A second read of the same folder keeps its rows until the new ones come.
          onEvent: (next) =>
            setListing((now) => (next.kind === 'reading' && now?.kind === 'read' ? now : next)),
          onEnd: (why) =>
            setListing({
              kind: 'failed',
              why: why?.code === 'forbidden' ? 'forbidden' : 'unavailable',
            }),
        }
      )
    }
  )

  createEffect(
    () => ({ at: place(), via: roam(), path: folder(), text: query().trim() }),
    ({ at, via, path, text }) => {
      setFound(undefined)
      if (!at || path === undefined || text === '') return
      const controller = new AbortController()
      const timer = setTimeout(() => {
        const input = { ...at, folder: path, query: text.slice(0, 200) }
        via.call('files.search', input, { signal: controller.signal }).then(
          ({ files, partial }) => {
            if (controller.signal.aborted) return
            const base = path === '/' ? '/' : `${path}/`
            const rows = files.map((each) => ({
              path: base + each.path,
              label: each.path,
              kind: each.kind,
            }))
            setFound({ rows, partial })
          },
          (failure: unknown) => {
            if (controller.signal.aborted || wasCancelled(failure)) return
            setFound({ rows: [], partial: false })
            setError(fileErrorText(failure))
          }
        )
      }, SEARCH_DELAY_MS)
      return () => {
        clearTimeout(timer)
        controller.abort()
      }
    }
  )

  createEffect(
    () => {
      const at = reach() && ready()
      return at === undefined ? undefined : { machine: at, folder: folder(), open: open() }
    },
    (now) => {
      if (now) left.set(now)
    }
  )

  const go = (path: string | undefined) => {
    setListing(undefined)
    setLimit(PAGE)
    setQuery('')
    setFolder(path)
  }
  /** Where Up goes: false at the top, undefined for the list of folders. */
  const up = createMemo((): string | undefined | false => {
    const now = folder()
    const has = reach()
    if (now === undefined || !has) return false
    if (has.access === 'use') return now === '/' ? false : parentOf(now)
    if (has.folders.includes(now)) return has.folders.length > 1 ? undefined : false
    return parentOf(now)
  })

  const openRow = (row: Row) => {
    if (row.kind === 'directory') {
      go(row.path)
      return
    }
    if (row.kind === 'file') {
      setOpen(row.path)
      return
    }
    // A link opens as what it leads to; Roam refuses one that leaves the person's folders.
    const at = place()
    if (!at) return
    let answered = false
    const stop = props.roam.watch(
      'files.shown',
      { ...at, path: row.path },
      {
        onEvent(event) {
          if (answered) return
          answered = true
          queueMicrotask(() => stop())
          if (place() !== at) return
          if (event.kind === 'failed')
            setError(
              event.why === 'unavailable'
                ? fileErrorText(new RoamError('unavailable'))
                : 'This link leads to something you cannot open.'
            )
          else if (event.entry.kind === 'directory') go(event.entry.path)
          else setOpen(event.entry.path)
        },
        onEnd(why) {
          if (!answered) setError(fileErrorText(why))
        },
      }
    )
  }

  const rows = createMemo<readonly Row[]>(() => {
    if (query().trim() !== '') return found()?.rows ?? []
    if (folder() === undefined)
      return (reach()?.folders ?? []).map((path) => ({
        path,
        label: nameOf(path),
        kind: 'directory' as const,
      }))
    const now = listing()
    return now?.kind === 'read'
      ? now.entries.map(({ path, name, kind, size }) => ({
          path,
          label: name,
          kind,
          ...(kind === 'file' ? { size } : {}),
        }))
      : []
  })
  const more = () => {
    const now = listing()
    if (query().trim() !== '' || now?.kind !== 'read') return 0
    return Math.max(0, Math.min(now.total, ROAM_FOLDER_ENTRIES_MAX) - now.entries.length)
  }
  const away = () => {
    const now = listing()
    return now?.kind === 'failed' && now.why === 'unavailable'
  }
  const searching = () => query().trim() !== '' && found() === undefined
  const reading = () =>
    searching() ||
    (query().trim() === '' &&
      folder() !== undefined &&
      (listing() === undefined || listing()?.kind === 'reading'))

  const canUpload = () => reach()?.access === 'use' && folder() !== undefined
  /** False once the pane is gone, so nothing after it is sent. */
  const send = async (
    file: File,
    at: FilesPlace,
    into: string,
    replace: boolean
  ): Promise<boolean> => {
    let taken = false
    setUploading(file.name)
    try {
      await sendFile(
        props.roam,
        () =>
          props.roam.call('files.upload', {
            ...at,
            folder: into,
            name: file.name,
            size: file.size,
            ...(replace ? { replace } : {}),
          }),
        file,
        { signal: uploads.signal }
      )
      setReads((now) => now + 1)
    } catch (failure) {
      if (wasCancelled(failure)) return false
      taken = failure instanceof RoamError && failure.code === 'conflict' && !replace
      if (!taken) setError(`${file.name}: ${fileErrorText(failure)}`)
    } finally {
      setUploading(undefined)
    }
    if (!taken) return true
    const agreed = await new Promise<boolean>((answer) =>
      setConflict({ name: file.name, folder: into, answer })
    )
    setConflict(undefined)
    return agreed ? send(file, at, into, true) : true
  }
  const upload = async (files: readonly File[]) => {
    const at = place()
    const into = folder()
    if (!at || into === undefined) return
    // One at a time: a name that is taken is asked about before the next file goes.
    for (const file of files) if (!(await send(file, at, into, false))) return
  }

  return (
    <section
      ref={keepFocus}
      class="flex h-full min-h-0 min-w-0 flex-col"
      aria-label="Files"
      data-roam-files
      onDragOver={(event: DragEvent) => {
        if (canUpload() && event.dataTransfer?.types.includes('Files')) event.preventDefault()
      }}
      onDrop={(event: DragEvent) => {
        const files = [...(event.dataTransfer?.files ?? [])]
        if (files.length === 0 || !canUpload() || uploading()) return
        event.preventDefault()
        void upload(files)
      }}
    >
      <Show when={machines()} fallback={<LoadingBar label="Loading files" />}>
        <Show when={(machines()?.length ?? 0) > 1}>
          <div class="shrink-0 px-2 pt-2">
            <Select<RoamMachine>
              options={[...(machines() ?? [])]}
              optionValue="machine"
              optionTextValue="name"
              value={machine() ?? null}
              onChange={(next: RoamMachine | null) => {
                if (next) setChosen(next.machine)
              }}
              itemComponent={(item) => (
                <SelectItem item={item.item}>
                  {item.item.rawValue.status === 'ready'
                    ? item.item.rawValue.name
                    : `${item.item.rawValue.name} (offline)`}
                </SelectItem>
              )}
            >
              <SelectTrigger aria-label="Machine" class="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent />
            </Select>
          </div>
        </Show>
        <Switch>
          <Match when={machines()?.length === 0}>
            <EmptyState
              title="No files here"
              detail={ended() ?? 'You do not have access to a machine in this workspace.'}
            />
          </Match>
          <Match when={machine()?.status === 'unavailable'}>
            <EmptyState
              title={`${machine()?.name ?? 'This machine'} is offline`}
              detail="Its files come back when it reconnects."
            />
          </Match>
          <Match when={ended() !== undefined && reach() === undefined}>
            <EmptyState title="Files are not available" detail={ended() ?? ''} />
          </Match>
          <Match when={reach() === undefined}>
            <LoadingBar label="Loading files" />
          </Match>
          <Match when={place() !== undefined && open() !== undefined ? open() : undefined}>
            {(path) => (
              <RoamFileViewer
                runs={props.runs}
                roam={props.roam}
                place={place()!}
                path={path()}
                onBack={() => setOpen(undefined)}
                {...(props.onMention ? { onMention: props.onMention } : {})}
              />
            )}
          </Match>
          <Match when={true}>
            <header class="flex min-w-0 shrink-0 items-center gap-1 px-2 pt-1.5">
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Up one folder"
                tooltip="Up one folder"
                disabled={up() === false}
                onClick={() => {
                  const to = up()
                  if (to !== false) go(to)
                }}
              >
                <ArrowUp aria-hidden="true" />
              </ActionButton>
              <span class="min-w-0 truncate text-sm font-medium" title={folder()}>
                {folder() === undefined ? 'Folders' : nameOf(folder()!)}
              </span>
              <div class="ms-auto flex shrink-0 items-center gap-1">
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={hidden() ? 'Hide hidden files' : 'Show hidden files'}
                  tooltip={hidden() ? 'Hide hidden files' : 'Show hidden files'}
                  onClick={() => setHidden((now) => !now)}
                >
                  <Show when={hidden()} fallback={<EyeOff aria-hidden="true" />}>
                    <Eye aria-hidden="true" />
                  </Show>
                </ActionButton>
                <ActionButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Refresh"
                  tooltip="Refresh"
                  disabled={folder() === undefined}
                  onClick={() => setReads((now) => now + 1)}
                >
                  <RotateCw aria-hidden="true" />
                </ActionButton>
                <Show when={reach()?.access === 'use'}>
                  <Input
                    ref={setPicker}
                    type="file"
                    multiple
                    class="sr-only w-px"
                    tabindex={-1}
                    aria-label="Files to upload"
                    onChange={(event: Event & { currentTarget: HTMLInputElement }) => {
                      const input = event.currentTarget
                      const files = [...(input.files ?? [])]
                      input.value = ''
                      void upload(files)
                    }}
                  />
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Upload files here"
                    tooltip="Upload files here"
                    disabled={!canUpload() || uploading() !== undefined}
                    onClick={() => picker()?.click()}
                  >
                    <Show when={uploading()} fallback={<Upload aria-hidden="true" />}>
                      {(name) => <Spinner size="inline" label={`Uploading ${name()}`} />}
                    </Show>
                  </ActionButton>
                </Show>
              </div>
            </header>
            <div class="shrink-0 p-2">
              <InputGroup size="sm">
                <InputGroupAddon align="inline-start">
                  <Search aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  type="search"
                  aria-label="Find a file"
                  placeholder="Find a file"
                  disabled={folder() === undefined}
                  value={query()}
                  onInput={(event: InputEvent & { currentTarget: HTMLInputElement }) =>
                    setQuery(event.currentTarget.value)
                  }
                />
              </InputGroup>
            </div>
            <div class="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
              <Show
                when={!reading()}
                fallback={<LoadingSkeleton label="Loading files" count={6} />}
              >
                <Show
                  when={rows().length > 0}
                  fallback={
                    <Show
                      when={query().trim() !== '' || listing()?.kind === 'read'}
                      fallback={
                        <EmptyState
                          title="This folder cannot be read"
                          detail={
                            away()
                              ? `${machine()?.name ?? 'The machine'} did not answer.`
                              : 'It may be gone, or outside what you can open.'
                          }
                          action={() => setReads((now) => now + 1)}
                          actionLabel="Try again"
                        />
                      }
                    >
                      <EmptyState
                        announceAs={query().trim() === '' ? undefined : 'status'}
                        title={query().trim() === '' ? 'Empty folder' : 'No matches'}
                        detail={
                          query().trim() === ''
                            ? 'Nothing is in this folder.'
                            : 'No file here has that name.'
                        }
                      />
                    </Show>
                  }
                >
                  <ul class="m-0 flex list-none flex-col gap-px p-0">
                    <For each={rows()}>
                      {(row) => (
                        <li>
                          <ListRow
                            class="w-full"
                            onClick={() => openRow(row)}
                            leading={
                              <FileTypeIcon
                                path={row.label}
                                folder={row.kind === 'directory'}
                                class="size-4"
                              />
                            }
                            trailing={
                              <Text variant="caption" tone="muted">
                                {row.kind === 'symlink' ? 'Link' : formatAttachmentSize(row.size)}
                              </Text>
                            }
                          >
                            <span class="block min-w-0 truncate text-start" title={row.label}>
                              {row.label}
                            </span>
                          </ListRow>
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={more() > 0}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      class="mt-1 w-full"
                      onClick={() =>
                        setLimit((now) => Math.min(now + PAGE, ROAM_FOLDER_ENTRIES_MAX))
                      }
                    >
                      {`Show ${Math.min(PAGE, more())} more`}
                    </Button>
                  </Show>
                  <Show when={query().trim() !== '' && found()?.partial}>
                    <Text variant="caption" tone="muted" class="mx-2 mt-2 block" role="status">
                      This folder is very large, so some matches may be missing.
                    </Text>
                  </Show>
                </Show>
              </Show>
            </div>
          </Match>
        </Switch>
      </Show>
      <AlertDialog
        open={conflict() !== undefined}
        onOpenChange={(next: boolean) => {
          if (!next) conflict()?.answer(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace this file?</AlertDialogTitle>
            <AlertDialogDescription>
              {`${conflict()?.name ?? 'This file'} is already in ${nameOf(conflict()?.folder ?? '')}. Replacing it cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Keep the old file
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              onClick={() => conflict()?.answer(true)}
            >
              Replace
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}
