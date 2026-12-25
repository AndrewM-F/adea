/*
 * Copyright (c) 2026 Adea contributors.
 *
 * Machine-wide janitor tab (#424 follow-up): junk regardless of origin —
 * git worktrees anywhere on the machine, developer-tool caches, Xcode
 * leftovers, derived data, caches, logs, stale temp files, and the Trash —
 * with bounded async sizing, a safe preview of what a worktree holds
 * (uncommitted work, unpushed commits), and an explicit, recoverable cleanup. The safety
 * contract is the host's; the tab only makes it legible: every item names its
 * disposal, nothing runs without a checked selection plus a plan confirmation
 * that names what will be removed and the total size, and the Trash (not a
 * hard delete) is the default destination.
 */
import type {
  DevError,
  JanitorCommitResult,
  JanitorItem,
  JanitorMeasurePage,
  JanitorPlan,
  JanitorScanReport,
} from '@adea-ai/types/dev-runtime'
import { ChevronDown, Sparkles, Trash2, X } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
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
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@adea-ai/ui/components/ui/collapsible'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'

import { PathPicker } from '../path-picker/path-picker'
import type { PathBrowse } from '../path-picker/path-browser'
import { HeroSize } from './resources-charts'
import { commandError } from './resources-stop-dialog'
import { sectionExpanded, toggleSection } from './resources-preview'
import { formatAge, formatSize, listPreview } from './resources-view-model'
import {
  janitorAgeLabel,
  janitorDisposalLabel,
  janitorFolderDraft,
  JANITOR_DISPOSAL_LABELS,
  janitorItemTitle,
  janitorMeasureIds,
  janitorQuickItems,
  janitorQuickMeasureWindows,
  janitorQuickSummary,
  janitorSections,
  janitorSelectionSummary,
  janitorWorktreeIsClean,
  janitorWorktreeWarnings,
  JANITOR_MAX_SELECTION,
  JANITOR_MEASURE_WINDOW,
  type JanitorSectionView,
} from './janitor-view-model'

export type JanitorRunner = <T>(
  operation:
    | 'dev.resources.janitorScan'
    | 'dev.resources.janitorMeasure'
    | 'dev.resources.janitorPlan'
    | 'dev.resources.janitorCommit',
  body: Record<string, unknown>,
  resource?: { kind: string; id: string; generation: number }
) => Promise<T>

function itemBytes(item: JanitorItem): number | undefined {
  if (item.bytes === undefined) return undefined
  const parsed = Number(item.bytes)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function ItemBadges(props: { item: JanitorItem }) {
  return (
    <>
      <For each={janitorWorktreeWarnings(props.item)}>
        {(warning) => (
          <Badge variant="warning" size="sm" data-janitor-warning={warning.kind}>
            <span class="min-w-0 truncate" title={warning.label}>
              {warning.label}
            </span>
          </Badge>
        )}
      </For>
      <Show when={janitorWorktreeIsClean(props.item)}>
        <Badge variant="outline" size="sm" data-janitor-warning="clean">
          Clean
        </Badge>
      </Show>
    </>
  )
}

/** True when a row has anything to show under its path: a worktree's state,
 * or a disposal other than the plain Trash move. */
function janitorRowBadges(item: JanitorItem): boolean {
  return (
    janitorWorktreeWarnings(item).length > 0 ||
    janitorWorktreeIsClean(item) ||
    janitorDisposalLabel(item) !== JANITOR_DISPOSAL_LABELS.trash
  )
}

/**
 * A long path cut in the middle: the folders before the last one give way to
 * an ellipsis, the last folder stays readable, and the full path is the
 * tooltip. The text content is still the whole path, for search and copy.
 */
function MiddlePath(props: { path: string; suffix?: string }) {
  const split = () => {
    const path = props.path
    // The slash stays with the last folder, so the tail never reads as a bare name.
    const cut = path.lastIndexOf('/', path.length - 2)
    return cut > 0 ? [path.slice(0, cut), path.slice(cut)] : ['', path]
  }
  return (
    <span class="dev-resources__middle-path dev-resources__code" title={props.path}>
      <span class="dev-resources__middle-path-head">{split()[0]}</span>
      <span class="dev-resources__middle-path-tail">{split()[1]}</span>
      <Show when={props.suffix}>
        {(suffix) => <span class="dev-resources__row-detail"> · {suffix()}</span>}
      </Show>
    </span>
  )
}

function SectionRows(props: {
  section: JanitorSectionView
  selected: ReadonlySet<string>
  /** True when the selection already holds the most one plan can name. */
  full: boolean
  busy: boolean
  onToggle(id: string, value: boolean): void
  onSelectAll(ids: readonly string[]): void
  onClear(ids: readonly string[]): void
  onExpand(ids: readonly string[]): void
}) {
  // Massive sections collapse to the first 8 rows, like the server lists.
  const preview = () =>
    listPreview(props.section.items, sectionExpanded(`janitor:${props.section.id}`))
  const allSelected = () => props.section.items.every((item) => props.selected.has(item.id))
  return (
    <section class="dev-resources__group" aria-label={props.section.title}>
      <div class="dev-resources__group-header">
        <Text as="h3" variant="overline">
          {props.section.title}
        </Text>
        <span class="dev-resources__row-detail">
          {props.section.items.length} {props.section.items.length === 1 ? 'item' : 'items'}
        </span>
        <span class="dev-resources__spacer" />
        <span class="dev-resources__row-detail">{formatSize(props.section.totalBytes)}</span>
        <Show when={props.section.items.length > 1}>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={props.busy}
            aria-label={`${allSelected() ? 'Clear' : 'Select all'}: ${props.section.title}`}
            onClick={() => {
              const ids = props.section.items.map((item) => item.id)
              if (ids.every((id) => props.selected.has(id))) props.onClear(ids)
              else props.onSelectAll(ids)
            }}
          >
            {allSelected() ? 'Clear' : 'Select all'}
          </Button>
        </Show>
      </div>
      <ul class="dev-resources__list">
        <For each={preview().visible} keyed={(item) => item.id}>
          {(item) => (
            <li class="dev-resources__check-row dev-resources__janitor-row">
              <Checkbox
                class="min-w-0"
                descriptionClass="min-w-0"
                checked={props.selected.has(item().id)}
                disabled={props.busy || (props.full && !props.selected.has(item().id))}
                label={<span title={janitorItemTitle(item())}>{janitorItemTitle(item())}</span>}
                description={
                  <MiddlePath
                    path={item().pathLabel}
                    {...(item().state === 'measured' || item().state === 'stale'
                      ? {}
                      : { suffix: 'measuring' })}
                  />
                }
                onChange={(value: boolean) => props.onToggle(item().id, value)}
              />
              <span class="dev-resources__janitor-side">
                <span class="dev-resources__server-memory">{formatSize(itemBytes(item()))}</span>
                <Show when={item().modifiedAt}>
                  {(modified) => (
                    <span class="dev-resources__row-detail">
                      {janitorAgeLabel(item())} {formatAge(Date.now() - Date.parse(modified()))} ago
                    </span>
                  )}
                </Show>
              </span>
              <Show when={janitorRowBadges(item())}>
                <span class="dev-resources__janitor-meta">
                  <ItemBadges item={item()} />
                  {/* A plain Trash move is what the tab says every item does;
                      only a different disposal is named on the row. */}
                  <Show when={janitorDisposalLabel(item()) !== JANITOR_DISPOSAL_LABELS.trash}>
                    <Badge variant={item().disposal === 'trash' ? 'outline' : 'warning'} size="sm">
                      <span class="min-w-0 truncate" title={janitorDisposalLabel(item())}>
                        {janitorDisposalLabel(item())}
                      </span>
                    </Badge>
                  </Show>
                </span>
              </Show>
            </li>
          )}
        </For>
      </ul>
      {/* One button for both, so it keeps the focus it was pressed with. */}
      <Show when={preview().hidden > 0 || (preview().expanded && props.section.items.length > 8)}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            const expand = preview().hidden > 0
            toggleSection(`janitor:${props.section.id}`, expand)
            if (expand) props.onExpand(props.section.items.map((item) => item.id))
          }}
        >
          {preview().hidden > 0 ? `Show ${preview().hidden} more` : 'Show less'}
        </Button>
      </Show>
    </section>
  )
}

export function JanitorTab(props: {
  report: JanitorScanReport
  items: readonly JanitorItem[]
  run: JanitorRunner
  /** The repository search is still running (or being stopped). */
  searching?: 'repositories' | 'stopping' | undefined
  onStopSearch?(): void
  /** Sizes the items; resolves when the host answered (or failed). */
  onMeasure(ids: readonly string[]): void | Promise<void>
  onRefresh(): void
  onDone(message: string): void
  /** Extra folders the search looks through, as stored (`~/Work`). */
  searchFolders: readonly string[]
  /** False when the host cannot store settings; the folder controls are then read-only. */
  canEditFolders: boolean
  onChangeFolders(folders: readonly string[]): void
  /** The host's native folder picker (desktop); typing a path always works. */
  pickFolder?: () => Promise<string | null | undefined>
  /** Lists folders for the path field's typeahead (`dev.project.browse`). */
  browse?: PathBrowse
}) {
  const [typedFolder, setTypedFolder] = createSignal('')
  let addFolderButton: HTMLButtonElement | undefined
  function addFolder(path: string): void {
    const next = janitorFolderDraft(props.searchFolders, path)
    if (next === undefined) return
    props.onChangeFolders(next)
    setTypedFolder('')
  }
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const [plan, setPlan] = createSignal<JanitorPlan>()
  const [confirming, setConfirming] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<DevError>()
  createNoticeToast(
    () => {
      const failure = error()
      return failure ? `${failure.message} (${failure.code})` : undefined
    },
    { key: 'resources-janitor' }
  )

  const sections = createMemo(() => janitorSections(props.items))

  // Size the visible window asynchronously: the pane asks the host for at
  // most the first 64 undiscovered items, and the sheet never blocks.
  // A memo, so a phase-two report on the same generation neither clears the
  // selection nor re-asks for sizes.
  const generation = createMemo(() => props.report.observationGeneration)
  createEffect(generation, (current) => {
    setSelected(new Set<string>())
    // Sizes are asked for once per generation (main's `on`), for the items listed now.
    const first = untrack(() => janitorMeasureIds(props.items))
    void untrack(() => props.onMeasure(first))
    // The one-click headline needs every quick item sized: one window at a
    // time, so a large cache folder never floods the host. A rescan stops it.
    const windows = untrack(() =>
      janitorQuickMeasureWindows(props.items.filter((item) => !first.includes(item.id)))
    )
    void (async () => {
      for (const window of windows) {
        if (untrack(generation) !== current) return
        await props.onMeasure(window)
      }
    })()
  })

  const quick = createMemo(() => janitorQuickSummary(props.items))
  const [cleaning, setCleaning] = createSignal(false)

  /** The one-click clean: every quick item, in plans of at most 100, each
   * removed for good. The host re-proves each item before it goes. */
  async function quickClean(): Promise<void> {
    const ids = janitorQuickItems(props.items).map((item) => item.id)
    if (ids.length === 0) return
    setError(undefined)
    setCleaning(true)
    setBusy(true)
    let deleted = 0
    let freed = 0
    let missed = 0
    try {
      for (let start = 0; start < ids.length; start += JANITOR_MAX_SELECTION) {
        const planned = await props.run<JanitorPlan>('dev.resources.janitorPlan', {
          itemIds: ids.slice(start, start + JANITOR_MAX_SELECTION),
          expectedGeneration: props.report.observationGeneration,
          quickClean: true,
        })
        const sizes = new Map(planned.items.map((item) => [item.id, itemBytes(item) ?? 0]))
        const result = await props.run<JanitorCommitResult>(
          'dev.resources.janitorCommit',
          { planId: planned.plan.id, planDigest: planned.plan.digest },
          planned.plan.resource
        )
        for (const outcome of result.outcomes) {
          if (outcome.outcome === 'deleted') {
            deleted += 1
            freed += sizes.get(outcome.itemId) ?? 0
          } else {
            missed += 1
          }
        }
      }
      props.onDone(
        `Freed ${formatSize(freed)}${
          missed > 0
            ? ` · ${missed} ${missed === 1 ? 'item was' : 'items were'} in use or gone`
            : ''
        }.`
      )
    } catch (failure) {
      setError(commandError(failure))
      if (deleted > 0) props.onDone(`Freed ${formatSize(freed)} before the clean stopped.`)
    } finally {
      setCleaning(false)
      setBusy(false)
      props.onRefresh()
    }
  }

  const chosen = createMemo(() => props.items.filter((item) => selected().has(item.id)))
  const summary = createMemo(() => janitorSelectionSummary(chosen()))

  const full = createMemo(() => selected().size >= JANITOR_MAX_SELECTION)

  function toggle(id: string, value: boolean): void {
    setSelected((current) => {
      const next = new Set(current)
      if (value && next.size < JANITOR_MAX_SELECTION) next.add(id)
      else if (!value) next.delete(id)
      return next
    })
  }

  /** Selects a whole section, up to the most one plan can name. */
  function selectAll(ids: readonly string[]): void {
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (next.size >= JANITOR_MAX_SELECTION) break
        next.add(id)
      }
      return next
    })
  }

  function clear(ids: readonly string[]): void {
    setSelected((current) => {
      const next = new Set(current)
      for (const id of ids) next.delete(id)
      return next
    })
  }

  /** Reads the sizes and worktree facts of the items a plan is about to
   * name, so the confirmation shows what each Trash move carries away. */
  async function measureChosen(ids: readonly string[]): Promise<void> {
    for (let start = 0; start < ids.length; start += JANITOR_MEASURE_WINDOW) {
      await props.run<JanitorMeasurePage>('dev.resources.janitorMeasure', {
        ids: ids.slice(start, start + JANITOR_MEASURE_WINDOW),
      })
    }
  }

  async function requestPlan(): Promise<void> {
    setError(undefined)
    setBusy(true)
    try {
      await measureChosen([...chosen()].map((item) => item.id))
      const requested = await props.run<JanitorPlan>('dev.resources.janitorPlan', {
        itemIds: [...chosen()].map((item) => item.id),
        expectedGeneration: props.report.observationGeneration,
      })
      setPlan(requested)
      setConfirming(true)
    } catch (failure) {
      setError(commandError(failure))
    } finally {
      setBusy(false)
    }
  }

  async function confirm(): Promise<void> {
    const current = plan()
    if (!current) return
    setBusy(true)
    setError(undefined)
    try {
      const result = await props.run<JanitorCommitResult>(
        'dev.resources.janitorCommit',
        { planId: current.plan.id, planDigest: current.plan.digest },
        current.plan.resource
      )
      const moved = result.outcomes.filter(
        (outcome) =>
          outcome.outcome === 'trashed' ||
          outcome.outcome === 'emptied' ||
          outcome.outcome === 'deleted' ||
          outcome.outcome === 'pruned'
      )
      const skipped = result.outcomes.filter(
        (outcome) => outcome.outcome === 'skipped' || outcome.outcome === 'failed'
      )
      props.onDone(
        `Cleaned ${moved.length} of ${result.outcomes.length} ${
          result.outcomes.length === 1 ? 'item' : 'items'
        }${skipped.length > 0 ? ` · ${skipped.length} skipped or failed` : ''}.`
      )
      setPlan(undefined)
      setConfirming(false)
      setSelected(new Set<string>())
      props.onRefresh()
    } catch (failure) {
      setError(commandError(failure))
    } finally {
      setBusy(false)
    }
  }

  const planned = () => plan()?.items ?? []
  const atRisk = () => planned().filter((item) => janitorWorktreeWarnings(item).length > 0).length

  return (
    <div class="dev-resources__tab dev-resources__tab--janitor">
      {/* One click for the junk anyone can clear: caches, logs and temporary
          files apps rebuild. Everything else waits in the review below. */}
      <div class="dev-resources__hero" data-janitor-quick>
        <div class="dev-resources__hero-line">
          <HeroSize bytes={quick().measuredBytes} />
          <span class="dev-resources__row-detail">
            <Show when={quick().pending > 0} fallback="junk ready to clean">
              <Spinner size="inline" label="Measuring" />
            </Show>
          </span>
          <span class="dev-resources__spacer" />
          <ActionButton
            type="button"
            variant="outline"
            size="sm"
            busy={cleaning()}
            busyLabel="Cleaning"
            tooltip="Removes caches, logs and old temporary files for good"
            disabled={quick().count === 0 || busy()}
            onClick={() => void quickClean()}
          >
            <Sparkles aria-hidden="true" />
            Clean
          </ActionButton>
        </div>
        <Show when={quick().parts.length > 0}>
          <ul
            class="dev-resources__list dev-resources__quick-parts"
            aria-label="Junk ready to clean"
          >
            <For each={quick().parts}>
              {(part) => (
                <li class="dev-resources__memory-row">
                  <span class="dev-resources__row-title">{part.title}</span>
                  <span class="dev-resources__spacer" />
                  <span class="dev-resources__server-memory">
                    {part.pending && part.bytes === 0 ? '—' : formatSize(part.bytes)}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <p class="dev-resources__note">
          Apps rebuild these on their own. Nothing personal and no project files are touched.
        </p>
      </div>

      <div class="dev-resources__adea-usage dev-resources__janitor-review">
        <Collapsible>
          <CollapsibleTrigger>
            <span class="dev-resources__adea-name">Review everything found</span>
            <span class="dev-resources__row-detail">
              {props.items.length} {props.items.length === 1 ? 'item' : 'items'}
            </span>
            <span class="dev-resources__spacer" />
            <ChevronDown class="dev-resources__chevron" aria-hidden="true" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div class="dev-resources__janitor-detail">
              <p class="dev-resources__note">Select items to move to the Trash.</p>

              <Show
                when={sections().length > 0}
                fallback={<p class="dev-resources__note">Nothing found in the usual places.</p>}
              >
                {/* By id: sizes and later finds arrive while the person picks, and must not rebuild
                    the row they are on. */}
                <For each={sections()} keyed={(section) => section.id}>
                  {(section) => (
                    <SectionRows
                      section={section()}
                      selected={selected()}
                      full={full()}
                      busy={busy()}
                      onToggle={toggle}
                      onSelectAll={selectAll}
                      onClear={clear}
                      onExpand={(ids) =>
                        props.onMeasure(
                          janitorMeasureIds(props.items.filter((item) => ids.includes(item.id)))
                        )
                      }
                    />
                  )}
                </For>
              </Show>

              <Show when={props.searching}>
                {(searching) => (
                  <p class="dev-resources__note" data-janitor-searching={searching()} role="status">
                    <Spinner
                      size="inline"
                      label={searching() === 'stopping' ? 'Stopping the search' : 'Still scanning'}
                    />{' '}
                    <Show when={searching() === 'repositories'}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => props.onStopSearch?.()}
                      >
                        Stop the search
                      </Button>
                    </Show>
                  </p>
                )}
              </Show>

              <Show when={!props.searching && props.report.discovery}>
                {(discovery) => (
                  <p class="dev-resources__note" data-janitor-discovery>
                    Looked through {discovery().repositoriesChecked}{' '}
                    {discovery().repositoriesChecked === 1 ? 'Git repository' : 'Git repositories'}{' '}
                    for worktrees (your home folder, skipping Library, Desktop, Documents and
                    Downloads).
                    {discovery().truncated
                      ? ' The search stopped early, so some items may be missing.'
                      : ''}
                  </p>
                )}
              </Show>

              <section class="dev-resources__settings-group" aria-label="Folders to search">
                <Text as="h3" variant="overline">
                  Folders to search
                </Text>
                <span class="dev-resources__row-detail">
                  Home and ADEA projects are always searched. Add folders to search more.
                </span>
                <Show when={props.searchFolders.length > 0}>
                  <ul class="dev-resources__chips">
                    <For each={props.searchFolders}>
                      {(folder) => (
                        <li class="dev-resources__chip">
                          <span class="dev-resources__code" title={folder}>
                            {folder}
                          </span>
                          <ActionButton
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            tooltip={`Stop searching ${folder}`}
                            aria-label={`Stop searching ${folder}`}
                            disabled={!props.canEditFolders || busy()}
                            onClick={() => {
                              // The chip goes: the keys move on before they are left on nothing.
                              addFolderButton?.focus()
                              props.onChangeFolders(
                                props.searchFolders.filter((entry) => entry !== folder)
                              )
                            }}
                          >
                            <X aria-hidden="true" />
                          </ActionButton>
                        </li>
                      )}
                    </For>
                  </ul>
                </Show>
                <div class="dev-resources__add-row">
                  <FormField
                    label="Add a folder"
                    hint="An absolute path, or one starting with ~/"
                    controlId="dev-resources-janitor-folder"
                  >
                    {/* The shared path field: folder typeahead, and Browse for the native panel. A
                picked or entered folder is added at once. */}
                    <PathPicker
                      id="dev-resources-janitor-folder"
                      size="sm"
                      value={typedFolder()}
                      disabled={!props.canEditFolders || busy()}
                      onValueChange={setTypedFolder}
                      onCommit={addFolder}
                      {...(props.browse ? { browse: props.browse } : {})}
                      {...(props.pickFolder ? { pick: props.pickFolder } : {})}
                    />
                  </FormField>
                  <Button
                    ref={(element: HTMLButtonElement) => (addFolderButton = element)}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!props.canEditFolders || busy()}
                    onClick={() => addFolder(typedFolder())}
                  >
                    Add
                  </Button>
                </div>
              </section>

              <div class="dev-resources__footer">
                <span class="dev-resources__row-main">
                  <span class="dev-resources__row-title">
                    <Show
                      when={summary().totalBytes !== undefined}
                      fallback={`${summary().count} selected`}
                    >
                      Frees about {formatSize(summary().totalBytes)}
                    </Show>
                  </span>
                  <span class="dev-resources__row-detail">
                    {summary().permanent
                      ? 'Includes steps that can’t be undone.'
                      : 'Moves to the Trash — recoverable until the Trash is emptied.'}
                    {full() ? ` Up to ${JANITOR_MAX_SELECTION} items per cleanup.` : ''}
                  </span>
                </span>
                <ActionButton
                  type="button"
                  variant="destructive"
                  size="sm"
                  busy={busy()}
                  busyLabel="Planning"
                  tooltip="Review before anything is removed"
                  disabled={summary().count === 0 || busy()}
                  onClick={() => void requestPlan()}
                >
                  <Trash2 aria-hidden="true" />
                  Clean up {summary().count} {summary().count === 1 ? 'item' : 'items'}…
                </ActionButton>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>

      <AlertDialog
        open={confirming()}
        onOpenChange={(open) => {
          if (!open && !busy()) {
            setConfirming(false)
            setPlan(undefined)
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader class="min-w-0">
            <AlertDialogTitle>
              Clean up {planned().length} {planned().length === 1 ? 'item' : 'items'}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Trash moves can be undone. Empties and Git prunes can't.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul class="dev-resources__list">
            <For each={planned()}>
              {(item) => (
                <li class="dev-resources__check-row">
                  <span class="dev-resources__row-main">
                    <span class="dev-resources__row-title">
                      <span class="dev-resources__code dev-resources__path">{item.pathLabel}</span>
                    </span>
                    <span class="dev-resources__row-detail">{janitorDisposalLabel(item)}</span>
                    <Show when={janitorWorktreeWarnings(item).length > 0}>
                      <span class="dev-resources__janitor-meta">
                        <ItemBadges item={item} />
                      </span>
                    </Show>
                  </span>
                  <span class="dev-resources__server-memory">{formatSize(itemBytes(item))}</span>
                </li>
              )}
            </For>
          </ul>
          <Show when={atRisk() > 0}>
            <p class="dev-resources__note" data-janitor-risk>
              {atRisk()} {atRisk() === 1 ? 'worktree has' : 'worktrees have'} uncommitted changes or
              commits no remote has. {atRisk() === 1 ? 'It moves' : 'They move'} to the Trash intact
              and the branches stay in their repositories, so nothing is lost until the Trash is
              emptied.
            </p>
          </Show>
          <p class="dev-resources__note">
            <Show
              when={plan()?.totalBytes !== undefined}
              fallback="Some sizes are not measured yet."
            >
              Total: about {formatSize(Number(plan()?.totalBytes))}
            </Show>
            . The plan is checked again right before anything moves.
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline" disabled={busy()}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={ActionButton}
              type="button"
              variant="destructive"
              busy={busy()}
              busyLabel="Cleaning up"
              disabled={plan() === undefined || busy()}
              closeOnClick={false}
              onClick={(event: MouseEvent) => {
                event.preventDefault()
                void confirm()
              }}
            >
              Clean up {planned().length} {planned().length === 1 ? 'item' : 'items'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
