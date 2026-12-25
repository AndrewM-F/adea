/*
 * The Markdown documents of one Pi Roam place (a project or a session): the list, and the opened
 * document in its stead. One column, so it fits a side pane and a phone alike. Documents an Octy
 * run or a task published stay in Results; these are the ones people and agents write together.
 */
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import type { RoamDocumentList, RoamDocumentRow } from '@adea-ai/types/roam/documents'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@adea-ai/ui/components/ui/dropdown-menu'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@adea-ai/ui/components/ui/input-group'
import { ModalDialog } from '@adea-ai/ui/components/ui/modal-dialog'
import { Ellipsis, FileText, Plus, Search } from '@lucide/solid'
import type { JSX } from '@solidjs/web'
import { For, Loading, Show, createEffect, createMemo, createSignal, untrack } from 'solid-js'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'

import { keepFocus } from './keep-place'
import { documentProblem, downloadMarkdown, type RoamDocumentsConnection } from './documents-model'
import { roamLeft } from './left'

const RoamDocumentView = lazy(
  () => import('./document-view').then((module) => ({ default: module.RoamDocumentView })),
  { dismiss: (props) => props.onBack?.() }
)

/** A search field earns its place once the list is longer than one look. */
const SEARCH_FROM = 8
const RETRY_MS = 3000

type Asking =
  | Readonly<{ kind: 'make' }>
  | Readonly<{ kind: 'rename'; row: RoamDocumentRow }>
  | Readonly<{ kind: 'remove'; row: RoamDocumentRow }>

type Opened = Readonly<{ document: string; name: string }>

export function RoamDocuments(props: {
  connection: RoamDocumentsConnection
  /** The Roam place to show; the one this Adea workspace maps to when left out. */
  workspace?: string
}): JSX.Element {
  const [list, setList] = createSignal<RoamDocumentList>()
  const [problem, setProblem] = createSignal<string>()
  const [opened, setOpened] = createSignal<Opened>()
  const left = createMemo(() => roamLeft<Opened>(`document:${props.workspace ?? ''}`))
  const open = (next: Opened | undefined) => {
    left().set(next)
    setOpened(next)
  }
  const [query, setQuery] = createSignal('')
  const [asking, setAsking] = createSignal<Asking>()

  // Told again and unchanged, they must not close the open document.
  const connection = createMemo(() => props.connection)
  const workspace = createMemo(() => props.workspace)
  createEffect(
    () => [connection(), workspace()] as const,
    ([roam, place]) => {
      setList(undefined)
      setProblem(undefined)
      setOpened(untrack(left).get())
      setQuery('')
      let stop: (() => void) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let over = false
      const watch = () => {
        stop = roam.watch('documents.list', place === undefined ? {} : { workspace: place }, {
          onEvent: (value) => {
            setProblem(undefined)
            setList(value)
          },
          onEnd: (error) => {
            if (over) return
            setList(undefined)
            setProblem(documentProblem('Documents could not be loaded', error))
            const code = error?.code
            if (code === 'unavailable' || code === 'failed' || code === 'busy')
              timer = setTimeout(watch, RETRY_MS)
          },
        })
      }
      watch()
      return () => {
        over = true
        clearTimeout(timer)
        stop?.()
      }
    }
  )

  const at = (document: string) =>
    props.workspace === undefined ? { document } : { workspace: props.workspace, document }
  const rows = createMemo(() => {
    const wanted = query().trim().toLowerCase()
    return (list()?.documents ?? [])
      .filter(({ name }) => name.toLowerCase().includes(wanted))
      .toSorted((a, b) => a.name.localeCompare(b.name))
  })
  // A rename by anyone shows in the open document's title too.
  const openedName = (shown: Opened) =>
    list()?.documents.find(({ document }) => document === shown.document)?.name ?? shown.name

  const download = async (row: RoamDocumentRow) => {
    try {
      const { markdown } = await props.connection.call('documents.read', at(row.document))
      downloadMarkdown(row.name, markdown)
    } catch (error) {
      notifyError(documentProblem('The document could not be downloaded', error))
    }
  }

  return (
    <div ref={keepFocus} class="flex min-h-0 min-w-0 flex-1 flex-col" data-roam-documents="">
      <Show
        when={opened()}
        keyed
        fallback={
          <>
            <Show when={list()?.mayMake || (list()?.documents.length ?? 0) >= SEARCH_FROM}>
              <div class="flex min-w-0 items-center justify-end gap-2 px-3 py-2">
                <Show when={(list()?.documents.length ?? 0) >= SEARCH_FROM}>
                  <InputGroup class="min-w-0 flex-1">
                    <InputGroupAddon align="inline-start">
                      <Search aria-hidden="true" />
                    </InputGroupAddon>
                    <InputGroupInput
                      type="search"
                      placeholder="Search documents"
                      aria-label="Search documents"
                      value={query()}
                      onInput={(event) => setQuery(event.currentTarget.value)}
                    />
                  </InputGroup>
                </Show>
                <Show when={list()?.mayMake}>
                  <Button type="button" size="sm" onClick={() => setAsking({ kind: 'make' })}>
                    <Plus aria-hidden="true" />
                    New document
                  </Button>
                </Show>
              </div>
            </Show>
            <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3 first:pt-3">
              <Show
                when={list() !== undefined || problem()}
                fallback={<LoadingSkeleton label="Loading documents" count={3} />}
              >
                <Show
                  when={rows().length > 0}
                  fallback={
                    <EmptyDescription data-roam-documents-empty="">
                      {problem() ??
                        (query().trim()
                          ? 'No documents match.'
                          : 'No documents yet. A document is Markdown that everyone here can edit at once.')}
                    </EmptyDescription>
                  }
                >
                  <ul class="m-0 flex list-none flex-col p-0">
                    <For each={rows()} keyed={(row) => row.document}>
                      {(row) => (
                        <DocumentRow
                          row={row()}
                          mayRename={list()?.mayRename ?? false}
                          mayRemove={list()?.mayRemove ?? false}
                          onOpen={() => open({ document: row().document, name: row().name })}
                          onDownload={() => void download(row())}
                          onRename={() => setAsking({ kind: 'rename', row: row() })}
                          onRemove={() => setAsking({ kind: 'remove', row: row() })}
                        />
                      )}
                    </For>
                  </ul>
                </Show>
              </Show>
            </div>
          </>
        }
      >
        {(shown) => (
          <Loading
            fallback={
              <div class="p-4">
                <LoadingSkeleton label="Opening the document" count={5} />
              </div>
            }
          >
            <RoamDocumentView
              connection={props.connection}
              at={at(shown.document)}
              name={openedName(shown)}
              mayComment={list()?.inSession ?? false}
              onBack={() => open(undefined)}
            />
          </Loading>
        )}
      </Show>
      <Show when={asking()} keyed>
        {(ask) => (
          <DocumentDialog
            ask={ask}
            onClose={() => setAsking(undefined)}
            run={async (name) => {
              if (ask.kind === 'make') {
                const place = props.workspace === undefined ? {} : { workspace: props.workspace }
                const { document } = await props.connection.call('documents.make', {
                  ...place,
                  name,
                })
                open({ document, name })
              } else if (ask.kind === 'rename') {
                await props.connection.call('documents.rename', { ...at(ask.row.document), name })
              } else await props.connection.call('documents.remove', at(ask.row.document))
            }}
          />
        )}
      </Show>
    </div>
  )
}

function DocumentRow(props: {
  row: RoamDocumentRow
  mayRename: boolean
  mayRemove: boolean
  onOpen: () => void
  onDownload: () => void
  onRename: () => void
  onRemove: () => void
}): JSX.Element {
  return (
    <li class="flex min-w-0 items-center gap-1" data-roam-document-row={props.row.document}>
      <Button
        type="button"
        variant="ghost"
        class="min-w-0 flex-1 justify-start"
        title={props.row.name}
        onClick={() => props.onOpen()}
      >
        <FileText aria-hidden="true" class="size-4 shrink-0 text-muted-foreground" />
        <span class="min-w-0 flex-1 truncate text-start">{props.row.name}</span>
        <Show when={props.row.inherited}>
          <span class="shrink-0 text-xs text-muted-foreground">Shared from above</span>
        </Show>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger
          as={ActionButton}
          variant="ghost"
          size="icon-xs"
          class="shrink-0"
          tooltip="More"
          aria-label={`More for ${props.row.name}`}
        >
          <Ellipsis aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent hideArrow>
          <DropdownMenuItem onSelect={() => props.onDownload()}>
            Download as Markdown
          </DropdownMenuItem>
          {/* A document from above is changed where it lives. */}
          <Show when={props.mayRename && !props.row.inherited}>
            <DropdownMenuItem onSelect={() => props.onRename()}>Rename</DropdownMenuItem>
          </Show>
          <Show when={props.mayRemove && !props.row.inherited}>
            <DropdownMenuItem variant="destructive" onSelect={() => props.onRemove()}>
              Delete
            </DropdownMenuItem>
          </Show>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  )
}

const DIALOG = {
  make: { title: 'New document', action: 'Create', failed: 'The document could not be created' },
  rename: {
    title: 'Rename document',
    action: 'Rename',
    failed: 'The document could not be renamed',
  },
  remove: {
    title: 'Delete document?',
    action: 'Delete',
    failed: 'The document could not be deleted',
  },
} as const

function DocumentDialog(props: {
  ask: Asking
  onClose: () => void
  run: (name: string) => Promise<void>
}): JSX.Element {
  const ask = props.ask
  const copy = DIALOG[ask.kind]
  const [name, setName] = createSignal(ask.kind === 'rename' ? ask.row.name : '')
  const [busy, setBusy] = createSignal(false)
  const ready = () => ask.kind === 'remove' || name().trim() !== ''
  const submit = async () => {
    if (!ready() || busy()) return
    setBusy(true)
    try {
      await props.run(name().trim())
      props.onClose()
    } catch (error) {
      notifyError(documentProblem(copy.failed, error))
      setBusy(false)
    }
  }
  return (
    <ModalDialog open onClose={() => props.onClose()} title={copy.title}>
      <form
        class="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Show
          when={ask.kind !== 'remove'}
          fallback={
            <p class="m-0 text-sm text-muted-foreground">
              “{ask.kind === 'remove' ? ask.row.name : ''}” and its text are deleted for everyone.
            </p>
          }
        >
          <FormField label="Name">
            <Input
              value={name()}
              maxlength={200}
              autofocus
              onInput={(event) => setName(event.currentTarget.value)}
            />
          </FormField>
        </Show>
        <div class="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => props.onClose()}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={ask.kind === 'remove' ? 'destructive' : 'default'}
            disabled={!ready() || busy()}
          >
            {copy.action}
          </Button>
        </div>
      </form>
    </ModalDialog>
  )
}
