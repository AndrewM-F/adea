/*
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * Licensed under the Apache License, Version 2.0.
 *
 * Add surface for binding a repository (#398, ADR 0011), in two steps: choose
 * and authorize a folder (the scan follows on its own), then review what was
 * found and add it. Composition follows the add flows substantially translated
 * from KiroCrew's ChatSidebar and Orca's AddRepoDialog (donor audit #398),
 * rebuilt for Solid, Adea tokens, and the authority boundary: this component
 * issues only `dev.project.bookmarks`, `dev.project.authorizeRoot`,
 * `dev.project.scan`, and `dev.project.import` commands. The import binds the
 * authorized root to the cloud project id the host supplies (`mintProjectId`);
 * the scan is a read-only preview of what the root contains, so the member
 * confirms one thing — adding this folder — and nothing here ever executes
 * install/bootstrap commands.
 *
 * The form lays itself out for a fitted dialog (see ./dialog-fit): its own
 * scroll area for the steps and an action row that stays in view.
 */
import type {
  DevCommand,
  DevOperation,
  DevReply,
  ProjectScanEntry,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { For, Show, createSignal, onMount } from 'solid-js'
import { FolderPlus } from 'lucide-solid'

import { buildDevCommand } from '../browser/command'
import {
  bookmarkRows,
  importBodyFor,
  scanNotice,
  scanPreviews,
  type ScanBookmarkRow,
  type ScanPreviewRow,
} from './scan-preview-model'
import { createProjectFolderPicker } from './project-folder-picker'
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Input } from '@adea-ai/ui/components/ui/input'
import { Label } from '@adea-ai/ui/components/ui/label'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Heading, Text } from '@adea-ai/ui/components/ui/typography'

export type AddProjectFormProps = Readonly<{
  scope: Scope
  execute(command: DevCommand): Promise<DevReply>
  /** Names of live projects, for the duplicate preview state. */
  knownProjectNames: readonly string[]
  onImported(): void
  announce(message: string): void
  /**
   * Supplies the cloud project id the import binds. The register keys every
   * binding by a cloud project id and never mints one itself; the Dev
   * sidebar passes the project being bound. The default mints a client UUID.
   */
  mintProjectId?: () => string
  /**
   * The host's native folder picker; when present the authorize step offers
   * "Choose folder…" and fills the path input from the picked folder. The
   * typed input remains the fallback, and the picked path still goes through
   * `dev.project.authorizeRoot` — the picker only fills the field, it never
   * widens authorization.
   */
  pickFolder?: () => Promise<string | null | undefined>
  /**
   * A path to fill the folder input with, for a caller that already has one
   * (a typed directory from project settings). It is only a prefill: the path
   * still goes through `dev.project.authorizeRoot` when the member authorizes it.
   */
  initialPath?: string
  /** Renders a secondary action beside "Add repository" that leaves the flow. */
  onCancel?: () => void
  /** The secondary action's label; "Cancel" unless the caller says otherwise. */
  cancelLabel?: string
}>

type ScanState =
  | Readonly<{ status: 'idle' }>
  | Readonly<{ status: 'scanning' }>
  | Readonly<{ status: 'failed'; message: string }>
  | Readonly<{
      status: 'ready'
      rootBookmarkId: string
      rows: readonly ScanPreviewRow[]
      notice?: string
    }>

/** Packages listed before the rest fold behind "Show all". */
const COLLAPSED_PACKAGE_ROWS = 5

export function AddProjectForm(props: AddProjectFormProps) {
  const [bookmarks, setBookmarks] = createSignal<readonly ScanBookmarkRow[]>([])
  const [bookmarksError, setBookmarksError] = createSignal('')
  const [selectedBookmarkId, setSelectedBookmarkId] = createSignal('')
  // The native picker is composed as its own unit: a cancelled or failed pick
  // leaves the typed path untouched, a repeated request is ignored while one is
  // in flight, and a completion that arrives after this form was torn down
  // changes nothing.
  const picker = createProjectFolderPicker({ pickFolder: () => props.pickFolder?.() })
  if (props.initialPath) picker.setPath(props.initialPath)
  const [authorizing, setAuthorizing] = createSignal(false)
  const [authorizeError, setAuthorizeError] = createSignal('')
  const [scan, setScan] = createSignal<ScanState>({ status: 'idle' })
  const [showAllPackages, setShowAllPackages] = createSignal(false)
  const [importing, setImporting] = createSignal(false)
  const [importError, setImportError] = createSignal('')

  /** Narrowed accessor for the ready scan; Show keys off its truthiness. */
  const readyScan = () => {
    const state = scan()
    return state.status === 'ready' ? state : undefined
  }
  const scannedRoot = () => {
    const id = readyScan()?.rootBookmarkId
    return bookmarks().find((bookmark) => bookmark.id === id)
  }
  const visiblePackages = () => {
    const rows = readyScan()?.rows ?? []
    return showAllPackages() ? rows : rows.slice(0, COLLAPSED_PACKAGE_ROWS)
  }

  const buildCommand = (operation: DevOperation, body: Record<string, unknown>): DevCommand =>
    buildDevCommand({ operation, scope: props.scope, body })

  const run = async (command: DevCommand): Promise<DevReply> => props.execute(command)

  const loadBookmarks = async (): Promise<void> => {
    const bookmarksReply = await run(buildCommand('dev.project.bookmarks', {})).catch(
      () => undefined
    )
    if (!bookmarksReply) {
      setBookmarksError('Authorized folders are unavailable on this runtime.')
      return
    }
    if (!bookmarksReply.ok) {
      setBookmarksError(`Authorized folders are unavailable: ${bookmarksReply.error.message}`)
      return
    }
    const page = bookmarksReply.value as { items: readonly Record<string, unknown>[] }
    setBookmarks(bookmarkRows(page.items))
    setBookmarksError('')
  }

  onMount(() => {
    void loadBookmarks()
  })

  const mintProjectId = () => props.mintProjectId?.() ?? crypto.randomUUID()

  /** Fills the path input from the host's native picker. A cancelled or
   *  failed pick leaves the typed value untouched. */
  const chooseFolder = async (): Promise<void> => picker.choose()

  /** Authorize one absolute host path as a project root, then scan it. The
   *  runtime proves owner consent host-side over the scope-bound channel;
   *  this form only presents the path and the resulting preview. */
  const authorizeFolder = async (): Promise<void> => {
    const absolutePath = picker.path().trim()
    if (absolutePath === '' || authorizing()) return
    setAuthorizing(true)
    setAuthorizeError('')
    const reply = await run(buildCommand('dev.project.authorizeRoot', { absolutePath }))
    setAuthorizing(false)
    if (!reply.ok) {
      setAuthorizeError(reply.error.message)
      return
    }
    const record = reply.value as { id: string; label: string }
    picker.setPath('')
    props.announce(`Authorized ${record.label}. Scanning it for projects…`)
    await loadBookmarks()
    setSelectedBookmarkId(record.id)
    await requestScan(record.id)
  }

  const requestScan = async (rootBookmarkId: string) => {
    setScan({ status: 'scanning' })
    setShowAllPackages(false)
    setImportError('')
    const reply = await run(buildCommand('dev.project.scan', { rootBookmarkId }))
    if (!reply.ok) {
      setScan({ status: 'failed', message: reply.error.message })
      return
    }
    const page = reply.value as {
      rootBookmarkId: string
      items: readonly ProjectScanEntry[]
      diagnostics: readonly string[]
    }
    // An entry without a manifest is a folder the scan walked past, not a package.
    const rows = scanPreviews(
      { items: page.items.filter((entry) => entry.packageManager !== 'unknown') },
      props.knownProjectNames
    )
    const notice = scanNotice(page.diagnostics ?? [])
    setScan({
      status: 'ready',
      rootBookmarkId: page.rootBookmarkId,
      rows,
      ...(notice ? { notice } : {}),
    })
  }

  /** Bind the scanned root to the project. The scan only previews it, so there
   *  is one import however many packages the root holds. */
  const addRepository = async () => {
    const state = readyScan()
    if (!state || importing()) return
    setImporting(true)
    setImportError('')
    const reply = await run(
      buildCommand('dev.project.import', importBodyFor(state.rootBookmarkId, mintProjectId()))
    ).catch(() => undefined)
    setImporting(false)
    if (!reply || !reply.ok) {
      const message = reply?.ok === false ? reply.error.message : 'The runtime is unavailable.'
      setImportError(`Could not add this repository: ${message}`)
      props.announce(`Could not add this repository: ${message}`)
      return
    }
    props.announce('Added the repository to this project.')
    props.onImported()
    setScan({ status: 'idle' })
  }

  return (
    <div class="flex min-h-0 flex-1 flex-col gap-3">
      <div class="dev-fitted-scroll">
        <section role="group" aria-label="Authorize a project folder" class="flex flex-col gap-2">
          <Heading as="h3" size="subsection">
            1. Choose the folder
          </Heading>
          <Text as="p" variant="caption" tone="muted">
            Pick the folder on this Mac that holds the repository. Authorizing it lets Adea read the
            folder; nothing is changed or run.
          </Text>
          <div class="flex items-center gap-2">
            <Label class="min-w-0 flex-1">
              <span class="sr-only">Folder path to authorize</span>
              <Input
                type="text"
                value={picker.path()}
                placeholder={
                  props.pickFolder ? 'Choose a folder, or paste its path' : 'Paste the folder path'
                }
                onInput={(event) => picker.setPath(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void authorizeFolder()
                }}
              />
            </Label>
            <Show when={props.pickFolder}>
              <Button
                type="button"
                variant="outline"
                class="shrink-0"
                disabled={picker.picking()}
                onClick={() => void chooseFolder()}
              >
                <FolderPlus aria-hidden="true" />
                {picker.picking() ? 'Choosing…' : 'Choose folder…'}
              </Button>
            </Show>
          </div>
          <Show when={authorizeError()}>
            <Alert variant="destructive">
              <AlertDescription>{authorizeError()}</AlertDescription>
            </Alert>
          </Show>
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={authorizing() || picker.path().trim() === ''}
              onClick={() => void authorizeFolder()}
            >
              {authorizing() ? 'Authorizing…' : 'Authorize folder'}
            </Button>
          </div>
          <Show when={bookmarksError()}>
            <Alert variant="destructive">
              <AlertDescription>{bookmarksError()}</AlertDescription>
            </Alert>
          </Show>
          <Show when={!bookmarksError() && bookmarks().length > 0}>
            <div class="flex flex-col gap-1">
              <Label>Or use a folder you already authorized</Label>
              <NativeSelect
                aria-label="Authorized root to scan"
                value={selectedBookmarkId()}
                onChange={(event) => {
                  const id = event.currentTarget.value
                  setSelectedBookmarkId(id)
                  if (id !== '') void requestScan(id)
                }}
                options={[
                  { value: '', label: 'Choose an authorized folder…' },
                  ...bookmarks().map((bookmark) => ({
                    value: bookmark.id,
                    label: `${bookmark.label} (${bookmark.kind})`,
                  })),
                ]}
              />
            </div>
          </Show>
        </section>

        <Show when={scan().status === 'scanning'}>
          <Text as="p" variant="caption" tone="muted" role="status">
            Scanning the folder…
          </Text>
        </Show>
        <Show when={scan().status === 'failed'}>
          <Alert variant="destructive">
            <AlertDescription>
              {(scan() as { status: 'failed'; message: string }).message}
            </AlertDescription>
          </Alert>
        </Show>
        <Show when={readyScan()}>
          {(ready) => (
            <section role="group" aria-label="Scan results" class="flex flex-col gap-2">
              <Heading as="h3" size="subsection">
                2. Review what was found
              </Heading>
              <Text as="p" variant="label">
                <Show when={scannedRoot()} fallback="This folder">
                  {(root) => <>{root().label}</>}
                </Show>{' '}
                will be added to this project.
              </Text>
              <Show when={scannedRoot()}>
                {(root) => (
                  <Text as="p" variant="caption" tone="muted" class="break-all">
                    {root().canonicalRoot}
                  </Text>
                )}
              </Show>
              <Show when={ready().notice}>
                <Text as="p" variant="caption" tone="muted" role="status">
                  {ready().notice}
                </Text>
              </Show>
              <Show
                when={ready().rows.length > 0}
                fallback={
                  <Text as="p" variant="caption" tone="muted">
                    No workspace packages were detected; the folder is added as it is.
                  </Text>
                }
              >
                <Text as="p" variant="caption" tone="muted">
                  {ready().rows.length === 1
                    ? '1 workspace package detected'
                    : `${ready().rows.length} workspace packages detected`}
                </Text>
                <ul class="flex flex-col" aria-label="Detected packages">
                  <For each={visiblePackages()}>
                    {(row) => (
                      <li class="flex items-center gap-2 py-1 text-sm">
                        <span class="min-w-0 truncate">{row.entry.name}</span>
                        <Show when={row.duplicate}>
                          <Badge
                            size="sm"
                            variant="warning"
                            title="A project with this name already exists"
                          >
                            dup
                          </Badge>
                        </Show>
                        <Text variant="caption" tone="muted" class="ms-auto shrink-0">
                          {row.entry.packageManager}
                        </Text>
                      </li>
                    )}
                  </For>
                </ul>
                <Show when={ready().rows.length > COLLAPSED_PACKAGE_ROWS}>
                  <div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-expanded={showAllPackages()}
                      onClick={() => setShowAllPackages((value) => !value)}
                    >
                      {showAllPackages()
                        ? 'Show fewer'
                        : `Show all ${ready().rows.length} packages`}
                    </Button>
                  </div>
                </Show>
              </Show>
            </section>
          )}
        </Show>
      </div>
      <Show when={importError()}>
        <Alert variant="destructive" class="shrink-0">
          <AlertDescription>{importError()}</AlertDescription>
        </Alert>
      </Show>
      <div class="dev-fitted-footer">
        <Show when={props.onCancel}>
          <Button type="button" variant="outline" onClick={() => props.onCancel?.()}>
            {props.cancelLabel ?? 'Cancel'}
          </Button>
        </Show>
        <Button
          type="button"
          disabled={readyScan() === undefined || importing()}
          onClick={() => void addRepository()}
        >
          {importing() ? 'Adding…' : 'Add repository'}
        </Button>
      </div>
    </div>
  )
}
