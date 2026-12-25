// Settings › Archived sessions. Every session archived on this device's runtime, grouped by
// project, with a search and a project filter. Unarchive puts a session back in the Dev sidebar;
// Delete removes it for good, one session, one project or the whole archive at a time.
import { notifyError, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import {
  archivedSessionOutcome,
  archivedSessionProjects,
  archivedWorkFolders,
  archivedWorkLine,
  hasArchivedWork,
  archiveTimeText,
  createArchivedSessionsClient,
  groupArchivedSessions,
  type ArchivedSessionGroup,
  type ArchivedSessionSummary,
} from '@adea-ai/dev-view/archived-sessions'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RuntimeSessionWork } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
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
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@adea-ai/ui/components/ui/select'
import { ArchiveRestore, GitBranch, Trash2 } from '@lucide/solid'
import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { focusAfterChange } from './settings-focus'
import { keyedRows } from './keyed-rows'

/** What a pending Delete removes: one session, one project's sessions, or every listed one. */
type DeleteTarget =
  | { kind: 'session'; item: ArchivedSessionSummary }
  | { kind: 'project'; group: ArchivedSessionGroup }
  | { kind: 'all'; items: readonly ArchivedSessionSummary[] }

type ProjectOption = { value: string; label: string }

const ALL_PROJECTS: ProjectOption = { value: '', label: 'All projects' }

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object' && 'error' in error) {
    const reason = (error as { error?: { message?: unknown } }).error?.message
    if (typeof reason === 'string' && reason) return reason
  }
  return 'The runtime did not answer.'
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

function IconAction(props: {
  label: string
  /** The session it acts on: every row has the same two actions. */
  session: string
  disabled?: boolean
  onClick: () => void
  icon: typeof Trash2
}) {
  return (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip={props.label}
      aria-label={`${props.label} ${props.session}`}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <props.icon aria-hidden="true" />
    </ActionButton>
  )
}

/**
 * The muted detail after a session's title, on the same line: the branch it worked on and, when
 * it did not just stop, how it ended. Either can be missing; with neither the title stands alone.
 */
function ArchivedSessionDetail(props: { branch?: string; outcome?: string }) {
  return (
    <span
      // Its width comes from what the title leaves on the line, so it never squeezes the title.
      class="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs text-muted-foreground contain-inline-size"
      data-archived-session-detail
    >
      <Show when={props.branch}>
        {(branch) => (
          <span class="flex min-w-0 shrink-1000 items-center gap-1" title={branch()}>
            <GitBranch class="size-3 shrink-0" aria-hidden="true" />
            <span class="truncate">{branch()}</span>
          </span>
        )}
      </Show>
      <Show when={props.outcome}>
        {(outcome) => <span class="min-w-0 truncate">{outcome()}</span>}
      </Show>
    </span>
  )
}

export type ArchivedSessionsSettingsProps = {
  /** The local Dev Runtime; omitted on the web, which has none. */
  runtime?: DevRuntimeService
  /** Project names from the workspace's project list; local projects fall back to their folder. */
  projectNames?: ReadonlyMap<string, string>
  /** The name the Dev sidebar gives a session that was never renamed. */
  sessionTitle?: (runtimeSessionId: string) => string
}

export function ArchivedSessionsSettings(props: ArchivedSessionsSettingsProps) {
  return (
    <Show
      when={props.runtime}
      fallback={
        <SettingsSection title="Archived sessions" bodyLayout="content">
          <EmptyDescription>Archived sessions live in ADEA Desktop.</EmptyDescription>
        </SettingsSection>
      }
    >
      {(runtime) => (
        <ArchivedSessionsPanel
          runtime={runtime()}
          projectNames={props.projectNames}
          sessionTitle={props.sessionTitle}
        />
      )}
    </Show>
  )
}

function ArchivedSessionsPanel(props: {
  runtime: DevRuntimeService
  projectNames?: ReadonlyMap<string, string>
  sessionTitle?: (runtimeSessionId: string) => string
}) {
  // The runtime is fixed for the panel's life; the client is built once from it.
  const client = createArchivedSessionsClient(untrack(() => props.runtime))
  const [items, setItems] = createSignal<readonly ArchivedSessionSummary[]>([])
  const [status, setStatus] = createSignal<'loading' | 'ready' | 'error'>('loading')
  const [loadError, setLoadError] = createSignal('')
  const [localNames, setLocalNames] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [branches, setBranches] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [query, setQuery] = createSignal('')
  const [projectId, setProjectId] = createSignal('')
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set())
  const [pending, setPending] = createSignal<DeleteTarget>()
  /** What the pending delete takes out of a sandbox, read before it can be confirmed (#336 Q18). */
  const [pendingWork, setPendingWork] = createSignal<{ reading: boolean; line?: string }>({
    reading: false,
  })
  /** Each pending session's work as read for the confirmation, so the delete can say where it went. */
  let readWork = new Map<string, RuntimeSessionWork | undefined>()

  const names = createMemo(() => {
    const merged = new Map(localNames())
    for (const [id, name] of props.projectNames ?? []) if (name.trim()) merged.set(id, name)
    return merged
  })

  const load = async () => {
    setStatus((current) => (current === 'ready' ? current : 'loading'))
    try {
      const [listed, local, worktreeBranches] = await Promise.all([
        client.list(),
        client.localProjectNames().catch(() => new Map<string, string>()),
        // The branch is a detail: without it a row still lists, with its title alone.
        client.branches().catch(() => new Map<string, string>()),
      ])
      // A session that was never renamed reads as it did in the sidebar, not as its id.
      const titled = (item: ArchivedSessionSummary) =>
        item.title === item.id && props.sessionTitle
          ? { ...item, title: props.sessionTitle(item.id) }
          : item
      setItems(listed.map(titled))
      setLocalNames(local)
      setBranches(worktreeBranches)
      setStatus('ready')
    } catch (error) {
      setLoadError(errorText(error))
      setStatus('error')
    }
  }
  onSettled(() => void load())

  const projects = createMemo(() => archivedSessionProjects(items(), names()))
  const projectOptions = createMemo<ProjectOption[]>(() => [
    ALL_PROJECTS,
    ...projects().map((project) => ({ value: project.id, label: project.name })),
  ])
  // A filter for a project whose last session went reads as All projects.
  const activeProjectId = () =>
    projects().some((project) => project.id === projectId()) ? projectId() : ''
  // A group keeps its object while its name and sessions are unchanged, and its section is keyed by
  // project: a keystroke redraws only the sections the search changes, not every row.
  let shownGroups: ArchivedSessionGroup[] = []
  const groups = createMemo(() => {
    shownGroups = groupArchivedSessions(
      items(),
      {
        query: query(),
        projectId: activeProjectId(),
        names: names(),
        branches: branches(),
      },
      shownGroups
    )
    return shownGroups
  })
  const groupRows = keyedRows(
    groups,
    (group) => group.projectId,
    (previous, next) => previous === next
  )
  const visible = createMemo(() => groups().flatMap((group) => group.items))

  const markBusy = (ids: readonly string[], on: boolean) =>
    setBusy((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (on) next.add(id)
        else next.delete(id)
      }
      return next
    })
  let panelSearch: HTMLInputElement | undefined
  /** Takes the sessions off the list; focus that was on one of them moves to the next one left. */
  const drop = (ids: ReadonlySet<string>) => {
    const shown = untrack(visible)
    const first = shown.findIndex((item) => ids.has(item.id))
    const next =
      shown.slice(Math.max(first, 0)).find((item) => !ids.has(item.id)) ??
      shown.findLast((item) => !ids.has(item.id))
    setItems((current) => current.filter((item) => !ids.has(item.id)))
    focusAfterChange(() => {
      const active = document.activeElement
      // Still on a control the person moved to meanwhile: leave it there.
      if (active?.isConnected && active !== document.body && !active.matches('[role="dialog"]'))
        return undefined
      return (
        (next &&
          document.querySelector<HTMLElement>(
            `[data-archived-session="${CSS.escape(next.id)}"] button:not(:disabled)`
          )) ??
        panelSearch
      )
    })
  }

  const unarchive = async (item: ArchivedSessionSummary) => {
    markBusy([item.id], true)
    try {
      await client.restore(item)
      drop(new Set([item.id]))
      notifySuccess(`Unarchived ${item.title}`)
    } catch (error) {
      notifyError(errorText(error), { key: 'archived-sessions' })
      void load()
    } finally {
      markBusy([item.id], false)
    }
  }

  const remove = async (targets: readonly ArchivedSessionSummary[]) => {
    const ids = targets.map((item) => item.id)
    markBusy(ids, true)
    const removed = new Set<string>()
    let failure: string | undefined
    // One at a time: each delete carries its own generation fence.
    for (const item of targets) {
      try {
        await client.remove(item)
        removed.add(item.id)
      } catch (error) {
        failure ??= errorText(error)
      }
    }
    drop(removed)
    markBusy(ids, false)
    // Where the deleted sessions' work was saved (#336 Q18): the folder, not a vague promise.
    const saved = archivedWorkFolders(
      targets
        .filter((item) => removed.has(item.id))
        .map((item) => readWork.get(item.id))
        .filter(hasArchivedWork)
    )
    const savedNote = saved.length > 0 ? { description: `Work saved to ${saved.join(', ')}` } : {}
    if (failure) {
      notifyError(
        removed.size ? `Deleted ${removed.size} of ${targets.length}. ${failure}` : failure,
        { key: 'archived-sessions' }
      )
      void load()
    } else if (targets.length > 1)
      notifySuccess(`Deleted ${plural(removed.size, 'session')}`, savedNote)
    else if (saved.length > 0 && targets[0]) notifySuccess(`Deleted ${targets[0].title}`, savedNote)
  }

  const targetsOf = (target: DeleteTarget): readonly ArchivedSessionSummary[] =>
    target.kind === 'session'
      ? [target.item]
      : target.kind === 'project'
        ? target.group.items
        : target.items

  /** Opens the confirmation, then reads each session's unsaved sandbox work into it. */
  const askDelete = (target: DeleteTarget) => {
    setPending(target)
    setPendingWork({ reading: true })
    void Promise.all(
      targetsOf(target).map((item) =>
        client.work(item).catch(() => ({ state: 'unknown' }) as const)
      )
    ).then((works) => {
      if (pending() !== target) return
      readWork = new Map(targetsOf(target).map((item, index) => [item.id, works[index]]))
      const line = archivedWorkLine(works)
      setPendingWork(line ? { reading: false, line } : { reading: false })
    })
  }

  const confirmDelete = () => {
    const target = pending()
    setPending(undefined)
    if (!target) return
    if (target.kind === 'session') void remove([target.item])
    else if (target.kind === 'project') void remove(target.group.items)
    else void remove(target.items)
  }

  const pendingTitle = () => {
    const target = pending()
    if (!target) return ''
    if (target.kind === 'session') return `Delete ${target.item.title}?`
    if (target.kind === 'project')
      return `Delete ${plural(target.group.items.length, 'archived session')} in ${target.group.name}?`
    return `Delete ${plural(target.items.length, 'archived session')}?`
  }

  return (
    <>
      <SettingsSection title="Archived sessions" bodyLayout="content">
        <div class="flex flex-wrap items-center gap-2">
          <Input
            ref={(element: HTMLInputElement) => (panelSearch = element)}
            type="search"
            class="min-w-40 flex-1"
            aria-label="Search archived sessions"
            placeholder="Search archived sessions"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <Select<ProjectOption>
            options={projectOptions()}
            value={projectOptions().find((option) => option.value === activeProjectId())}
            onChange={(option) => setProjectId(option?.value ?? '')}
            optionValue="value"
            optionTextValue="label"
            itemComponent={(item) => (
              <SelectItem item={item.item}>
                <span class="block truncate" title={item.item.rawValue.label}>
                  {item.item.rawValue.label}
                </span>
              </SelectItem>
            )}
          >
            <SelectTrigger class="w-44 max-w-full" aria-label="Project">
              <SelectValue />
            </SelectTrigger>
            <SelectContent class="w-max min-w-(--anchor-width) max-w-(--available-width)" />
          </Select>
          <Button
            type="button"
            variant="outline"
            disabled={visible().length === 0 || busy().size > 0}
            onClick={() => askDelete({ kind: 'all', items: visible() })}
          >
            Delete all
          </Button>
        </div>
        <Show when={status() === 'error'}>
          <EmptyDescription role="status">{loadError()}</EmptyDescription>
        </Show>
        <Show when={status() === 'ready' && groups().length === 0}>
          <EmptyDescription role="status">
            {items().length === 0 ? 'No archived sessions.' : 'No matches.'}
          </EmptyDescription>
        </Show>
      </SettingsSection>
      <For each={groupRows()}>
        {(row) => (
          <SettingsSection
            title={row.item().name}
            data-archived-project={row.item().projectId}
            action={
              <>
                <span class="text-xs text-muted-foreground tabular-nums">
                  {row.item().items.length}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Delete all in ${row.item().name}`}
                  disabled={row.item().items.some((item) => busy().has(item.id))}
                  onClick={() => askDelete({ kind: 'project', group: row.item() })}
                >
                  Delete all
                </Button>
              </>
            }
          >
            <For each={row.item().items}>
              {(item) => (
                <div
                  class="flex min-h-11 flex-wrap items-center gap-x-2 px-4 py-1.5"
                  data-archived-session={item.id}
                >
                  {/* Too narrow for a readable title beside the date and actions, they take the next line. */}
                  <span class="flex min-w-0 grow basis-48 items-baseline gap-2">
                    <span class="min-w-0 shrink truncate text-sm" title={item.title}>
                      {item.title}
                    </span>
                    <ArchivedSessionDetail
                      // A Sandbox session names its own branch: its worktree is the main checkout.
                      branch={
                        item.branch ??
                        (item.worktreeId ? branches().get(item.worktreeId) : undefined)
                      }
                      outcome={archivedSessionOutcome(item.lifecycle)}
                    />
                  </span>
                  <span class="ms-auto flex max-w-full min-w-0 items-center gap-2">
                    <span class="min-w-0 truncate text-xs text-muted-foreground tabular-nums">
                      {archiveTimeText(item.archivedAt)}
                    </span>
                    <IconAction
                      label="Unarchive"
                      session={item.title}
                      icon={ArchiveRestore}
                      disabled={busy().has(item.id)}
                      onClick={() => void unarchive(item)}
                    />
                    <IconAction
                      label="Delete"
                      session={item.title}
                      icon={Trash2}
                      disabled={busy().has(item.id)}
                      onClick={() => askDelete({ kind: 'session', item })}
                    />
                  </span>
                </div>
              )}
            </For>
          </SettingsSection>
        )}
      </For>
      <AlertDialog open={pending() !== undefined} onOpenChange={(open) => !open && setPending()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{pendingTitle()}</AlertDialogTitle>
            <AlertDialogDescription data-archived-delete-work>
              {pendingWork().reading
                ? 'Checking for unsaved work…'
                : (pendingWork().line ?? "This can't be undone.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel as={Button} type="button" variant="outline">
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              as={Button}
              type="button"
              variant="destructive"
              disabled={pendingWork().reading}
              onClick={confirmDelete}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
