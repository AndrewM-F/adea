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
import { FolderPlus, Trash2, X } from 'lucide-solid'
import { createEffect, createMemo, createSignal, For, on, Show } from 'solid-js'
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
import { Alert, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Checkbox } from '@adea-ai/ui/components/ui/checkbox'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'

import { commandError } from './resources-stop-dialog'
import { sectionExpanded, toggleSection } from './resources-preview'
import { formatAge, formatSize, listPreview } from './resources-view-model'
import {
  janitorAgeLabel,
  janitorDisposalLabel,
  janitorFolderDraft,
  janitorItemTitle,
  janitorMeasureIds,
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
            {warning.label}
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
            onClick={() => {
              const ids = props.section.items.map((item) => item.id)
              if (ids.every((id) => props.selected.has(id))) props.onClear(ids)
              else props.onSelectAll(ids)
            }}
          >
            {props.section.items.every((item) => props.selected.has(item.id))
              ? 'Clear'
              : 'Select all'}
          </Button>
        </Show>
      </div>
      <ul class="dev-resources__list">
        <For each={preview().visible}>
          {(item) => (
            <li class="dev-resources__check-row">
              <Checkbox
                checked={props.selected.has(item.id)}
                disabled={props.busy || (props.full && !props.selected.has(item.id))}
                label={janitorItemTitle(item)}
                description={
                  item.state === 'measured' || item.state === 'stale'
                    ? item.pathLabel
                    : `${item.pathLabel} · measuring…`
                }
                onChange={(value: boolean) => props.onToggle(item.id, value)}
              />
              <span class="dev-resources__janitor-meta">
                <Show when={item.modifiedAt}>
                  {(modified) => (
                    <span class="dev-resources__row-detail">
                      {janitorAgeLabel(item)} {formatAge(Date.now() - Date.parse(modified()))} ago
                    </span>
                  )}
                </Show>
                <span class="dev-resources__server-memory">{formatSize(itemBytes(item))}</span>
                <ItemBadges item={item} />
                <Badge variant={item.disposal === 'trash' ? 'outline' : 'warning'} size="sm">
                  {janitorDisposalLabel(item)}
                </Badge>
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={preview().hidden > 0}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            toggleSection(`janitor:${props.section.id}`, true)
            props.onExpand(props.section.items.map((item) => item.id))
          }}
        >
          Show {preview().hidden} more
        </Button>
      </Show>
      <Show when={preview().expanded && props.section.items.length > 8}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => toggleSection(`janitor:${props.section.id}`, false)}
        >
          Show less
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
  onMeasure(ids: readonly string[]): void
  onRefresh(): void
  onDone(message: string): void
  /** Extra folders the search looks through, as stored (`~/Work`). */
  searchFolders: readonly string[]
  /** False when the host cannot store settings; the folder controls are then read-only. */
  canEditFolders: boolean
  onChangeFolders(folders: readonly string[]): void
  /** The host's native folder picker (desktop); typing a path always works. */
  pickFolder?: () => Promise<string | null | undefined>
}) {
  const [typedFolder, setTypedFolder] = createSignal('')
  const [picking, setPicking] = createSignal(false)
  function addFolder(path: string): void {
    const next = janitorFolderDraft(props.searchFolders, path)
    if (next === undefined) return
    props.onChangeFolders(next)
    setTypedFolder('')
  }
  async function choose(): Promise<void> {
    if (picking() || !props.pickFolder) return
    setPicking(true)
    try {
      const picked = await props.pickFolder()
      if (typeof picked === 'string' && picked.length > 0) addFolder(picked)
    } catch {
      // A failed pick leaves the typed path as the fallback.
    } finally {
      setPicking(false)
    }
  }
  const [selected, setSelected] = createSignal<ReadonlySet<string>>(new Set())
  const [plan, setPlan] = createSignal<JanitorPlan>()
  const [confirming, setConfirming] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<DevError>()

  const sections = createMemo(() => janitorSections(props.items))

  // Size the visible window asynchronously: the pane asks the host for at
  // most the first 64 undiscovered items, and the sheet never blocks.
  // A memo, so a phase-two report on the same generation neither clears the
  // selection nor re-asks for sizes.
  const generation = createMemo(() => props.report.observationGeneration)
  createEffect(
    on(generation, () => {
      setSelected(new Set<string>())
      props.onMeasure(janitorMeasureIds(props.items))
    })
  )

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
    <div class="dev-resources__tab">
      <p class="dev-resources__note">
        Everything here is junk regardless of what created it, including worktrees and caches Adea
        never made. Nothing is removed until you select it and confirm; cleanup moves items to the
        Trash so they stay recoverable. A dependency or build folder is offered only when Git
        ignores it and nothing in its project has changed for 30 days.
      </p>

      <Show
        when={sections().length > 0}
        fallback={<p class="dev-resources__note">Nothing found in the usual places.</p>}
      >
        <For each={sections()}>
          {(section) => (
            <SectionRows
              section={section}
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
            {searching() === 'stopping'
              ? 'Stopping the search…'
              : 'Still looking for worktrees and stale dependency folders. The list above is usable now.'}{' '}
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
            {discovery().repositoriesChecked === 1 ? 'Git repository' : 'Git repositories'} for
            worktrees (your home folder, skipping Library, Desktop, Documents and Downloads).
            {discovery().truncated
              ? ' The search stopped early, so some items may be missing.'
              : ''}
          </p>
        )}
      </Show>

      <Show when={error()}>
        {(failure) => (
          <Alert variant="destructive">
            <AlertDescription>
              {failure().message} <span class="dev-resources__code">({failure().code})</span>
            </AlertDescription>
          </Alert>
        )}
      </Show>

      <section class="dev-resources__settings-group" aria-label="Folders to search">
        <Text as="h3" variant="overline">
          Folders to search
        </Text>
        <span class="dev-resources__row-detail">
          Your home folder and Adea’s projects are always searched. Add a folder to look for
          repositories, worktrees, and stale dependencies there too (for example one under
          Documents).
        </span>
        <Show when={props.searchFolders.length > 0}>
          <ul class="dev-resources__chips">
            <For each={props.searchFolders}>
              {(folder) => (
                <li class="dev-resources__chip">
                  <span class="dev-resources__code">{folder}</span>
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip={`Stop searching ${folder}`}
                    aria-label={`Stop searching ${folder}`}
                    disabled={!props.canEditFolders || busy()}
                    onClick={() =>
                      props.onChangeFolders(props.searchFolders.filter((entry) => entry !== folder))
                    }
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
            <Input
              id="dev-resources-janitor-folder"
              value={typedFolder()}
              disabled={!props.canEditFolders || busy()}
              onInput={(event) => setTypedFolder(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') addFolder(typedFolder())
              }}
            />
          </FormField>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!props.canEditFolders || busy()}
            onClick={() => addFolder(typedFolder())}
          >
            Add
          </Button>
          <Show when={props.pickFolder}>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!props.canEditFolders || busy() || picking()}
              onClick={() => void choose()}
            >
              <FolderPlus aria-hidden="true" />
              Choose folder…
            </Button>
          </Show>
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
              ? 'Includes permanent steps: emptying Trash entries or pruning Git registry entries.'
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
          tooltip="Plans the cleanup, then asks you to confirm exactly what will be removed"
          disabled={summary().count === 0 || busy()}
          onClick={() => void requestPlan()}
        >
          <Trash2 aria-hidden="true" />
          Clean up {summary().count} {summary().count === 1 ? 'item' : 'items'}…
        </ActionButton>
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
          <AlertDialogHeader>
            <AlertDialogTitle>
              Clean up {planned().length} {planned().length === 1 ? 'item' : 'items'}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Everything named below is removed exactly as stated. Trash moves are recoverable;
              emptying Trash entries and Git prunes are not.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <ul class="dev-resources__list">
            <For each={planned()}>
              {(item) => (
                <li class="dev-resources__check-row">
                  <span class="dev-resources__row-main">
                    <span class="dev-resources__row-title">
                      <span class="dev-resources__code">{item.pathLabel}</span>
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
            <Alert variant="warning" data-janitor-risk>
              <AlertDescription>
                {atRisk()} {atRisk() === 1 ? 'worktree has' : 'worktrees have'} uncommitted changes
                or commits no remote has. {atRisk() === 1 ? 'It moves' : 'They move'} to the Trash
                intact and the branches stay in their repositories, so nothing is lost until the
                Trash is emptied.
              </AlertDescription>
            </Alert>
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
          <Show when={error()}>
            {(failure) => (
              <Alert variant="destructive">
                <AlertDescription>
                  {failure().message} <span class="dev-resources__code">({failure().code})</span>
                </AlertDescription>
              </Alert>
            )}
          </Show>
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
