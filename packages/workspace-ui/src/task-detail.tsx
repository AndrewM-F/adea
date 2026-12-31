import { foldSearchText } from '@adea-ai/ui/lib/text'
import {
  SEALED_TEXT_PLACEHOLDERS,
  type AgentSummary,
  type ProjectSummary,
  type TaskSummary,
} from '@adea-ai/types'

import { AgentAvatarMark, agentAvatarSrc } from './agent-avatars'
import { describeExecutionAttempt } from './execution-location-copy'
import {
  captureDialogBackgroundState,
  hasVisibleModal,
  restoreDialogBackgroundState,
} from './dialog-background-state'
import {
  Archive,
  Bot,
  Check,
  CheckCircle2,
  CircleSlash,
  MessageCircle,
  Play,
  Plus,
  RotateCcw,
  Send,
  Square,
  type LucideIcon,
} from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Dynamic } from '@solidjs/web'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@adea-ai/ui/components/ui/alert-dialog'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { Input } from '@adea-ai/ui/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  type MenuSwatchTone,
} from '@adea-ai/ui/components/ui/select'
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@adea-ai/ui/components/ui/sheet'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'

import { keepFocus } from './keep-focus'
import { keyedRows } from './keyed-rows'
import type { PrivateContentResolver } from './platform'
import { ProjectIcon } from './project-icon'
import { createClientRequestId } from './request-id'
import {
  dropTaskBackgroundLease,
  hasTaskBackgroundLease,
  holdTaskBackgroundLease,
} from './task-background-lease'
import {
  kindOptions,
  laneFor,
  priorityOptions,
  swatchTone,
  taskWriteFailureCopy,
} from './task-presentation'
import { editableTaskProjects } from './task-write-access'
import { taskReopenTarget } from './task-reopen'
import { taskUnreadable } from './unlisted-task'

type TaskUpdate = Readonly<{
  kind?: TaskSummary['kind']
  objective?: string
  priority?: TaskSummary['priority']
  title?: string
}>

type SharedProps = Readonly<{
  agents: readonly AgentSummary[]
  busy: boolean
  onClose: () => void
  /** The edits of a write that failed, to carry on with. */
  draft?: TaskDraft
  /** What the person changed so far, or nothing. */
  onDraft?: (draft: TaskDraft | undefined) => void
  /** A write of the draft starts; the result is told whether it arrived. */
  onSend?: (draft: TaskDraft) => (arrived: boolean) => void
  /** Shows why something failed as a toast; null takes the last one down. */
  onError?: (message: string | null) => void
  /**
   * The element focused when the person asked for this panel. A host that
   * loads the panel on demand captures it at the request, since focus can move
   * while the panel loads; absent, the element focused at setup is used.
   */
  opener?: HTMLElement
  /** Where focus returns with no opener left, such as a card redrawn in another lane. */
  returnFocus?: () => HTMLElement | undefined
  privateContent?: PrivateContentResolver
  projects: readonly ProjectSummary[]
  tasks: readonly TaskSummary[]
  /** The person changes tasks only in the projects they edit (`WorkspaceSummary.tasksReadOnly`). */
  tasksReadOnly?: boolean
}>

type CreateProps = SharedProps &
  Readonly<{
    mode: 'create'
    /** A create failed after the panel closed: why. */
    onCreateFailed?: (message: string) => void
    onCreate: (
      input: Readonly<{
        kind?: TaskSummary['kind']
        objective: string
        priority: TaskSummary['priority']
        projectId?: string
        title: string
      }>,
      /** The same for every try of the same draft, so a lost answer never makes a second task. */
      requestKey: string
    ) => Promise<void>
  }>

type EditProps = SharedProps &
  Readonly<{
    mode: 'edit'
    /** The open task; once it left the list, as it was last there. */
    task: TaskSummary
    /** The task is not in the board's list any more. */
    unlisted?: boolean
    /** Reads the task by its id. */
    onRead?: (taskId: string) => Promise<TaskSummary>
    /** A save failed after the panel closed: why, and the task. */
    onSaveFailed?: (message: string, task: TaskSummary) => void
    onArchive: (task: TaskSummary) => Promise<void>
    onAssign: (task: TaskSummary, agentId: string | null) => Promise<void>
    onCancel: (task: TaskSummary) => Promise<void>
    onComplete: (task: TaskSummary) => Promise<void>
    onDependencies: (task: TaskSummary, dependencyIds: readonly string[]) => Promise<void>
    onMoveProject: (task: TaskSummary, projectId: string | null) => Promise<void>
    onOpenConversation: (task: TaskSummary) => void
    onQueue: (task: TaskSummary) => Promise<void>
    onReview: (task: TaskSummary) => Promise<void>
    onStart: (task: TaskSummary) => Promise<void>
    onUpdate: (task: TaskSummary, update: TaskUpdate) => Promise<void>
  }>

/** The fields a person edits, as the panel holds them. */
type TaskFields = Readonly<{
  title: string
  objective: string
  kind: TaskSummary['kind']
  priority: TaskSummary['priority']
  agentId: string | null
  projectId: string | null
  dependencyIds: readonly string[]
}>

/** The fields an edit changed, and what each held when the person changed it. */
export type TaskDraft = Readonly<{
  changes: Partial<TaskFields>
  from: TaskBase
  request?: CreateRequest
}>

/** A create already sent, by what it asked for. */
type CreateRequest = Readonly<{ content: string; key: string }>

/** A task's fields as last read, with the sealed description its text may stand for. */
type TaskBase = TaskFields & Readonly<{ sealedObjective?: string }>

const FIELDS = [
  'title',
  'objective',
  'kind',
  'priority',
  'agentId',
  'projectId',
  'dependencyIds',
] as const satisfies readonly (keyof TaskFields)[]

const taskBase = (task: TaskSummary | undefined): TaskBase => ({
  // Words this device cannot open are placeholders: left out, so no edit is saved over the real ones.
  title: task?.unopened ? '' : (task?.title ?? ''),
  objective: task?.unopened ? '' : (task?.objective ?? ''),
  sealedObjective: task?.objectiveContentRefId,
  kind: task?.kind ?? 'feature',
  priority: task?.priority ?? 'normal',
  agentId: task?.agentId ?? null,
  projectId: task?.projectId ?? null,
  dependencyIds: task?.dependencyIds ?? [],
})

const sameField = (name: keyof TaskFields, left: TaskFields, right: TaskFields) =>
  name === 'dependencyIds'
    ? JSON.stringify(left.dependencyIds.toSorted()) ===
      JSON.stringify(right.dependencyIds.toSorted())
    : left[name] === right[name]

/** Whether a field changed between two reads of the task. */
const fieldMoved = (name: keyof TaskFields, left: TaskBase, right: TaskBase) =>
  !sameField(name, left, right) ||
  (name === 'objective' && left.sealedObjective !== right.sealedObjective)

const TITLE_LIMIT = 200
const OBJECTIVE_LIMIT = 20_000
/** How many unlinked tasks the dependency list shows; search reaches the rest. */
const DEPENDENCY_PAGE = 50
const NONE = ''

// A task's title is folded once for dependency search and kept with the row until it is replaced.
const foldedTaskTitles = new WeakMap<TaskSummary, string>()
const foldedTaskTitle = (task: TaskSummary): string => {
  let folded = foldedTaskTitles.get(task)
  if (folded === undefined) {
    folded = foldSearchText(task.title)
    foldedTaskTitles.set(task, folded)
  }
  return folded
}

type PickerOption = Readonly<{
  value: string
  label: string
  Icon: () => JSX.Element
  /** The card-badge tint this option shows as a leading dot; absent for pickers without a tone. */
  swatch?: MenuSwatchTone
}>

/**
 * A labelled picker. The shared Select's trigger is a combobox, which needs a
 * focus press before its list opens; a task's Type and Priority fields open on
 * the first press, so the trigger carries the button role and the visible label
 * names it through `aria-labelledby`. The list keeps the Select's keyboard and
 * listbox contract.
 */
function PickerField(
  props: Readonly<{
    label: string
    value: string
    options: readonly PickerOption[]
    disabled?: boolean
    onChange: (value: string) => void
  }>
) {
  const labelId = createUniqueId()
  const selected = () => props.options.find((option) => option.value === props.value)
  return (
    <div class="conventional-task-panel__field">
      <span id={labelId} class="conventional-task-panel__label">
        {props.label}
      </span>
      <Select<PickerOption>
        options={[...props.options]}
        // The trigger shows the saved value from props, and the root keeps that
        // selection so reopening the list marks the saved option for assistive
        // technology. The swatch stays the visible leading mark on the trigger.
        value={selected()}
        onChange={(option) => option && props.onChange(option.value)}
        optionValue="value"
        optionTextValue="label"
        disabled={props.disabled}
        itemComponent={(item) => (
          <SelectItem item={item.item} swatch={item.item.rawValue.swatch}>
            <span class="conventional-task-panel__option">
              <Dynamic component={item.item.rawValue.Icon} />
              <span class="max-w-64 min-w-0 truncate" title={item.item.rawValue.label}>
                {item.item.rawValue.label}
              </span>
            </span>
          </SelectItem>
        )}
      >
        <SelectTrigger class="w-full" aria-labelledby={labelId}>
          <span class="conventional-task-panel__option">
            <Show when={selected()}>{(option) => <Dynamic component={option().Icon} />}</Show>
            <span class="min-w-0 truncate" title={selected()?.label}>
              {selected()?.label}
            </span>
          </span>
        </SelectTrigger>
        {/* As wide as its longest option, so a name is not cut at the trigger's width. */}
        <SelectContent class="w-auto min-w-(--anchor-width)" />
      </Select>
    </div>
  )
}

const iconOption = (
  value: string,
  label: string,
  Icon: LucideIcon,
  swatch?: MenuSwatchTone
): PickerOption => ({ value, label, Icon: () => <Icon aria-hidden="true" />, swatch })

/** An archived project or agent still holds the task, so its field says so instead of going blank. */
const missingOption = (
  id: string | null,
  rows: readonly { key: string }[],
  label: string,
  Icon: LucideIcon
) => (id && !rows.some((row) => row.key === id) ? [iconOption(id, label, Icon)] : [])

const kindPickerOptions = kindOptions.map((option) =>
  iconOption(option.value, option.label, option.Icon, swatchTone(option.badge))
)
const priorityPickerOptions = priorityOptions.map((option) =>
  iconOption(option.value, option.label, option.Icon, swatchTone(option.badge))
)

/**
 * The moves the task allows now. Each takes the used one's place (Start, then Begin work), so the
 * keyboard stays on the group: on the next move, a held Enter would make that one too.
 */
function TaskActions(props: { children: JSX.Element }) {
  let section: HTMLElement | undefined
  onSettled(() => (section ? keepFocus(section, () => section) : undefined))
  return (
    <section
      ref={(element) => (section = element)}
      tabindex={-1}
      class="conventional-task-panel__actions outline-none"
      aria-label="Task actions"
    >
      {props.children}
    </section>
  )
}

/**
 * Creates or edits one Task in an inset Sheet — the same docked panel the
 * Appearance settings use: a heading over a rule, a scrolling body and a
 * full-width footer that holds the decision. The board stays where it is.
 *
 * Edits are a draft. Save is offered only while there is something to save, and
 * saving closes the panel at once: the board already shows the change (task
 * writes are optimistic), and a write the server refuses is reported on the
 * board. Escape, the close button and Cancel discard the draft. Lifecycle
 * actions (Start, Complete…) apply immediately because they are moves, not
 * edits.
 */
export function TaskPanel(props: CreateProps | EditProps) {
  const editing = () => (props.mode === 'edit' ? props : undefined)
  const [readTask, setReadTask] = createSignal<TaskSummary>()
  const [unreadable, setUnreadable] = createSignal(false)
  /** The open task as it is now: the board's copy, or a newer one read since it left the list. */
  const openTask = () => {
    const listed = editing()?.task
    const read = readTask()
    return listed && read && read.version > listed.version ? read : listed
  }
  const readOnly = () => Boolean(openTask()?.readOnly)
  /** Set when the person must keep the task in a project they edit. */
  const editableProjects = () => editableTaskProjects(props.tasksReadOnly, props.projects)
  const initial = props.mode === 'edit' ? props.task : undefined
  const restored = props.draft
  let request = restored?.request
  const first: TaskFields = {
    ...taskBase(initial),
    ...(initial ? {} : { projectId: untrack(editableProjects)?.[0]?.id ?? null }),
    ...restored?.changes,
  }
  const [title, setTitle] = createSignal(first.title)
  const [objective, setObjective] = createSignal(first.objective)
  const [kind, setKind] = createSignal<TaskSummary['kind']>(first.kind)
  const [priority, setPriority] = createSignal<TaskSummary['priority']>(first.priority)
  const [agentId, setAgentId] = createSignal<string | null>(first.agentId)
  const [projectId, setProjectId] = createSignal<string | null>(first.projectId)
  const [dependencyIds, setDependencyIds] = createSignal<readonly string[]>(first.dependencyIds)
  // What the draft is an edit of. A field the person left alone follows the task; one they
  // changed keeps the value they started from, which is how a clash with a newer edit is seen.
  const [base, setBase] = createSignal<TaskBase>(restored?.from ?? taskBase(initial))
  const [dependencyQuery, setDependencyQuery] = createSignal('')
  const [status, setStatus] = createSignal<string | null>(null)
  createNoticeToast(status, { key: 'task-detail-error' })
  const [titleError, setTitleError] = createSignal<string | undefined>()
  const [saving, setSaving] = createSignal(false)
  // The sheet must close through Kobalte's own lifecycle: the dialog restores
  // the background's aria-hidden/pointer-events state while it closes, and the
  // parent unmounts this panel in response to onClose. Unmounting first (the
  // previous `open` constant + immediate onClose) raced that restoration and
  // could leave the workspace frame aria-hidden, hiding the board from role
  // queries while it stayed visually rendered.
  const [sheetOpen, setSheetOpen] = createSignal(true)
  const [closePending, setClosePending] = createSignal(false)
  // Set when this panel unmounts. Kobalte dispatches the close autofocus from
  // a timer, so after the board has swapped this panel for another task the
  // stale callback still fires — on a detached content element. It must then
  // do nothing: the newer panel owns the selection, the background, and focus.
  let disposed = false
  const { promise: unmounted, resolve: unmount } = Promise.withResolvers<void>()
  const closeSheet = () => {
    if (closePending()) return
    setClosePending(true)
    setSheetOpen(false)
  }
  // A dismissal waits for a create in flight. The create's own close calls
  // closeSheet: it runs in the tick that clears `saving`, and Solid 2 shows
  // that write only after the next flush, so this guard would refuse it.
  const requestClose = () => {
    if (saving()) return
    closeSheet()
  }
  // Capture the frame element and the state this panel found before its modal
  // hid it, and restore exactly that state once the modal is gone. Kobalte
  // defers its aria-hidden write with setTimeout → requestAnimationFrame and
  // never guards that write against disposal, so a write scheduled before
  // close can land afterwards; this panel-owned repair re-checks on the same
  // deferral window and on frame attribute mutations, restoring only the state
  // captured here. The element is captured once: restoration is bound to the
  // frame the panel actually covered, never to whatever element a later
  // navigation rendered into the same selector.
  const frameElement =
    typeof document === 'undefined'
      ? undefined
      : document.querySelector<HTMLElement>('.workspace-frame')
  const capturedBackground = captureDialogBackgroundState(
    frameElement,
    typeof document === 'undefined' ? { style: { pointerEvents: '' } } : document.body
  )
  // A panel mounted while another modal was still visible (its own sheet was
  // mid-close) records that: the hidden state it found is the other modal's
  // containment, not this frame's baseline, so neither this panel's release
  // nor any lease built from it may restore the frame back into hiding.
  const capturedWhileOtherModalOpen =
    typeof document === 'undefined' ? false : hasVisibleModal(document)
  // The shared Sheet marks the page inert element by element instead of hiding
  // the workspace frame with aria-hidden. The frame still leaves the
  // accessibility tree while this modal is up: the close paths below restore
  // exactly the state captured before it opened.
  createEffect(
    () => sheetOpen(),
    (open) => {
      if (!open || typeof document === 'undefined' || !frameElement) return
      if (capturedBackground?.ariaHidden === null && !frameElement.hasAttribute('aria-hidden'))
        frameElement.setAttribute('aria-hidden', 'true')
    }
  )
  // Capture the opener synchronously at panel setup: the dialog's own
  // auto-focus can otherwise win the race and make the shared restoration
  // target an element inside the closing content.
  const restoreFocusTarget =
    props.opener ??
    (typeof document === 'undefined' || typeof HTMLElement === 'undefined'
      ? undefined
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : undefined)
  // One lease owns the frame's post-close restoration at a time, and it is
  // the earliest close that is still unfinished: a panel mounted while that
  // lease is alive contributes nothing (the lease's other-modal guard defers
  // its work while the new modal owns the background and restores the true
  // pre-open baseline once the last modal closes). Cancelling on mount would
  // hand the baseline to this panel's capture — which, taken mid-close, saw
  // the previous modal's hidden state and would write it back after closing.
  onCleanup(() => {
    disposed = true
    unmount()
    if (typeof document === 'undefined' || !capturedBackground) return
    if (hasTaskBackgroundLease()) return
    let cancelled = false
    const restore = () => {
      // Bound to the captured element: a frame replaced by navigation is never
      // read or written, and losing it ends the lease instead of leaving an
      // observer behind.
      if (!frameElement?.isConnected) {
        cancel()
        return
      }
      restoreDialogBackgroundState({
        element: frameElement,
        body: document.body,
        captured: capturedBackground,
        capturedWhileOtherModalOpen,
        hasOtherModal: () => hasVisibleModal(document),
      })
    }
    let observer: MutationObserver | undefined
    const cancel = () => {
      cancelled = true
      observer?.disconnect()
      dropTaskBackgroundLease(cancel)
    }
    if (typeof MutationObserver !== 'undefined' && frameElement) {
      // The lease is owned by this close until the board (or the frame) is
      // gone. A write Kobalte scheduled before disposal can land at any later
      // frame, so it deliberately does not expire on a timer; it only ever
      // restores the state captured before this panel's modal opened and
      // skips while a visible modal owns the background. Solid disposes
      // parent cleanups before child ones (verified: TaskBoard's cancelling
      // cleanup runs first), so a lease created by this panel's own unmount
      // is bounded by the frame's lifetime, not by the board's cancel — the
      // frame-disconnect check above is the guarantee.
      observer = new MutationObserver(() => {
        if (!cancelled) restore()
      })
      observer.observe(frameElement, {
        attributes: true,
        attributeFilter: ['aria-hidden', 'inert'],
      })
      // Frame replacement can nest the removal below body, so liveness needs
      // the subtree, not just body's direct children.
      observer.observe(document.body, { childList: true, subtree: true })
    }
    holdTaskBackgroundLease(cancel)
    // Release the background once on the same deferral boundary Kobalte uses;
    // later writes are caught by the observers above.
    setTimeout(() =>
      requestAnimationFrame(() => {
        if (!cancelled) restore()
      })
    )
  })

  const trimmedTitle = () => title().trim()
  const trimmedObjective = () => objective().trim()
  const draft = (): TaskFields => ({
    title: trimmedTitle(),
    objective: trimmedObjective(),
    kind: kind(),
    priority: priority(),
    agentId: agentId(),
    projectId: projectId(),
    dependencyIds: dependencyIds(),
  })
  const changed = (name: keyof TaskFields) => !sameField(name, draft(), base())
  const dirty = () => FIELDS.some(changed)
  // Someone else changed a field this draft also changes: saving would overwrite their edit.
  const overwritesNewerEdit = (task: TaskSummary) => {
    const now = taskBase(task)
    return FIELDS.some(
      (name) => changed(name) && fieldMoved(name, base(), now) && !sameField(name, draft(), now)
    )
  }
  createEffect(
    () => openTask(),
    (task) => {
      if (!task) return
      untrack(() => {
        const now = taskBase(task)
        const mine = draft()
        const before = base()
        const moved = FIELDS.filter((name) => fieldMoved(name, before, now))
        const untouched = moved.filter((name) => sameField(name, mine, before))
        const settled = moved.filter(
          (name) => untouched.includes(name) || sameField(name, mine, now)
        )
        if (!settled.length) return
        if (untouched.includes('title')) setTitle(now.title)
        if (untouched.includes('objective')) setObjective(now.objective)
        if (untouched.includes('kind')) setKind(now.kind)
        if (untouched.includes('priority')) setPriority(now.priority)
        if (untouched.includes('agentId')) setAgentId(now.agentId)
        if (untouched.includes('projectId')) setProjectId(now.projectId)
        if (untouched.includes('dependencyIds')) setDependencyIds(now.dependencyIds)
        setBase({
          ...before,
          ...Object.fromEntries(settled.map((name) => [name, now[name]])),
          ...(settled.includes('objective') ? { sealedObjective: now.sealedObjective } : {}),
        })
      })
    }
  )
  const draftNow = (): TaskDraft => ({
    changes:
      props.mode === 'create'
        ? draft()
        : Object.fromEntries(FIELDS.filter(changed).map((name) => [name, draft()[name]])),
    from: base(),
    ...(request ? { request } : {}),
  })
  // A new task is one from its first word: the project it starts in is not the person's.
  createEffect(
    () => {
      const typed = props.mode === 'edit' ? dirty() : trimmedTitle() || trimmedObjective()
      return typed ? draftNow() : undefined
    },
    (now) => props.onDraft?.(now)
  )
  /** Archive was pressed in this panel, which then closes itself. */
  const [archiving, setArchiving] = createSignal(false)
  const gone = () => {
    if (!openTask() || archiving()) return undefined
    if (openTask()!.lifecycleState === 'archived') return 'archived'
    return editing()!.unlisted && unreadable() ? 'unavailable' : undefined
  }
  // A task out of the list is read by itself, and again each time the list changes without it.
  createEffect(
    () => {
      const edit = editing()
      return edit?.unlisted
        ? { id: edit.task.id, onRead: edit.onRead, tasks: edit.tasks }
        : undefined
    },
    (left) => {
      if (!left) return
      let active = true
      left.onRead?.(left.id).then(
        (found) => {
          if (!active) return
          setUnreadable(false)
          setReadTask(found)
        },
        // Any other failure says nothing about the task, so the panel carries on.
        (error: unknown) => {
          if (active && taskUnreadable(error)) setUnreadable(true)
        }
      )
      return () => {
        active = false
      }
    }
  )
  createEffect(gone, (why) => {
    if (!why || !untrack(sheetOpen)) return
    untrack(() => {
      props.onError?.(
        why === 'archived' ? 'This task was archived.' : 'This task is no longer available.'
      )
      // Unsaved text stays up to be copied.
      if (!dirty()) closeSheet()
    })
  })
  const titleValid = () => trimmedTitle().length > 0 && trimmedTitle().length <= TITLE_LIMIT
  const canSave = () =>
    !saving() && !props.busy && !gone() && titleValid() && (props.mode === 'create' || dirty())
  const fieldsDisabled = () => props.busy || saving() || readOnly()

  // Refetches hand these lists fresh object identities; keying by id keeps the
  // open list's rows (and their hover/focus) stable.
  const projectRows = keyedRows(
    () => (readOnly() ? props.projects : (editableProjects() ?? props.projects)),
    (project) => project.id
  )
  const agentRows = keyedRows(
    () => props.agents,
    (agent) => agent.id
  )
  const projectOptions = createMemo<PickerOption[]>(() => [
    ...(editableProjects() && !readOnly()
      ? []
      : [{ value: NONE, label: 'No project', Icon: () => <CircleSlash aria-hidden="true" /> }]),
    ...missingOption(base().projectId, projectRows(), 'Unavailable project', Archive),
    ...projectRows().map((entry) => ({
      value: entry.item().id,
      label: entry.item().name,
      Icon: () => <ProjectIcon iconKey={entry.item().iconKey} />,
    })),
  ])
  const agentOptions = createMemo<PickerOption[]>(() => [
    { value: NONE, label: 'Unassigned', Icon: () => <CircleSlash aria-hidden="true" /> },
    ...missingOption(base().agentId, agentRows(), 'Unavailable agent', Bot),
    ...agentRows().map((entry) => ({
      value: entry.item().id,
      label: entry.item().name,
      Icon: () => (
        <Show when={entry.item().external} fallback={<Bot aria-hidden="true" />}>
          <AgentAvatarMark src={agentAvatarSrc(entry.item())} class="size-4 shrink-0" />
        </Show>
      ),
    })),
  ])

  // The tasks that wait on this one, directly or through others: linking one would be a cycle,
  // which the server refuses. Index each dependency's dependents once per task list update so a
  // long chain does not scan every task for every node it reaches.
  const dependents = createMemo(() => {
    const found = new Set<string>()
    if (!initial) return found
    const byDependency = new Map<string, TaskSummary[]>()
    for (const task of props.tasks)
      for (const dependencyId of task.dependencyIds) {
        const waiting = byDependency.get(dependencyId)
        if (waiting) waiting.push(task)
        else byDependency.set(dependencyId, [task])
      }
    const pending = [initial.id]
    for (let id = pending.pop(); id; id = pending.pop())
      for (const task of byDependency.get(id) ?? [])
        if (!found.has(task.id)) {
          found.add(task.id)
          pending.push(task.id)
        }
    return found
  })
  const dependencySearch = createMemo(() => foldSearchText(dependencyQuery().trim()))
  const dependencyCandidates = createMemo(() => {
    const needle = dependencySearch()
    return props.tasks.filter(
      (task) =>
        task.id !== initial?.id &&
        !dependents().has(task.id) &&
        task.lifecycleState !== 'archived' &&
        (needle === '' || foldedTaskTitle(task).includes(needle))
    )
  })
  // Saved links lead, and a page of the rest follows: a large board has thousands of tasks. The
  // order follows the saved links, so a row stays put when it is pressed.
  const dependencyPage = createMemo(() => {
    const saved = new Set(base().dependencyIds)
    const linked = new Set(dependencyIds())
    const matches = dependencyCandidates()
    const rest = matches.filter((task) => !saved.has(task.id))
    return [
      ...matches.filter((task) => saved.has(task.id)),
      ...rest.filter((task, index) => index < DEPENDENCY_PAGE || linked.has(task.id)),
    ]
  })
  const dependencyRows = keyedRows(dependencyPage, (task) => task.id)
  const toggleDependency = (taskId: string) =>
    setDependencyIds((ids) =>
      ids.includes(taskId) ? ids.filter((id) => id !== taskId) : [...ids, taskId]
    )

  const validate = () => {
    if (!trimmedTitle() && !openTask()?.unopened) {
      setTitleError('Give the task a title.')
      return false
    }
    if (trimmedTitle().length > TITLE_LIMIT) {
      setTitleError(`Keep the title under ${TITLE_LIMIT} characters.`)
      return false
    }
    setTitleError(undefined)
    return true
  }

  /** The writes a Save makes, in order, each against the version the last left. */
  const pendingWrites = (edit: EditProps) => {
    const writes: ((task: TaskSummary) => Promise<void>)[] = []
    const update: {
      kind?: TaskSummary['kind']
      objective?: string
      priority?: TaskSummary['priority']
      title?: string
    } = {}
    if (changed('title') && trimmedTitle()) update.title = trimmedTitle()
    // A task always has an objective, so a cleared description keeps the one it had.
    if (changed('objective') && trimmedObjective() && trimmedObjective().length <= OBJECTIVE_LIMIT)
      update.objective = trimmedObjective()
    if (changed('kind')) update.kind = kind()
    if (changed('priority')) update.priority = priority()
    if (Object.keys(update).length) writes.push((task) => edit.onUpdate(task, update))
    const nextAgent = agentId()
    const nextProject = projectId()
    const nextDependencies = dependencyIds()
    if (changed('agentId')) writes.push((task) => edit.onAssign(task, nextAgent))
    if (changed('projectId')) writes.push((task) => edit.onMoveProject(task, nextProject))
    if (changed('dependencyIds')) writes.push((task) => edit.onDependencies(task, nextDependencies))
    return writes
  }

  /** A write can fail after the person left Kanban and this panel with it: the board says so. */
  const reportTo = (onError: SharedProps['onError']) => (message: string) => {
    if (disposed) onError?.(message)
    else setStatus(message)
  }

  const save = async () => {
    if (!canSave() || !validate()) return
    setStatus(null)
    props.onError?.(null)
    if (props.mode === 'create') {
      setSaving(true)
      const input = {
        kind: kind(),
        // The description is optional; the title is what needs doing when it is left blank.
        objective: trimmedObjective() || trimmedTitle(),
        priority: priority(),
        ...(projectId() ? { projectId: projectId()! } : {}),
        title: trimmedTitle(),
      }
      const content = JSON.stringify(input)
      if (request?.content !== content) request = { content, key: createClientRequestId() }
      const sent = props.onSend?.(draftNow())
      const { onCreateFailed, onError } = props
      let created = false
      try {
        await props.onCreate(input, request.key)
        created = true
      } catch (error) {
        const message = taskWriteFailureCopy(error, 'create')
        if (!disposed) setStatus(message)
        else if (onCreateFailed) onCreateFailed(message)
        else onError?.(message)
      } finally {
        sent?.(created)
        setSaving(false)
      }
      // Close through the dialog lifecycle so the modal restores the
      // background before the board unmounts this panel.
      if (created) closeSheet()
      return
    }
    const edit = props
    // The draft stays open on a clash, and a second Save is the person's choice to replace it.
    if (overwritesNewerEdit(openTask()!)) {
      setBase(taskBase(openTask()!))
      edit.onError?.('This task changed elsewhere. Save again to replace that change.')
      return
    }
    const writes = pendingWrites(edit)
    // A task moves on while its panel is open (Octy starts it, a card is reviewed), so a save
    // names its version now.
    const saved = openTask()!
    let current: TaskSummary = saved
    const onSaveFailed = edit.onSaveFailed
    const sent = edit.onSend?.(draftNow())
    // Close through the dialog lifecycle: the writes are optimistic, so the
    // board already shows the result, but the panel must stay mounted until
    // the modal has restored the background (a bare onClose unmounts early and
    // can leave the workspace frame aria-hidden).
    requestClose()
    try {
      for (const write of writes) {
        await write(current)
        current = { ...current, version: current.version + 1 }
      }
      sent?.(true)
    } catch (error) {
      // The panel that brings the edits back is a new one: it opens once this one has gone.
      await unmounted
      sent?.(false)
      onSaveFailed?.(taskWriteFailureCopy(error, 'save'), saved)
    }
  }

  const runLifecycle = async (action: (task: TaskSummary) => Promise<void>) => {
    const edit = editing()
    if (!edit) return false
    setStatus(null)
    const report = reportTo(edit.onError)
    try {
      await action(openTask()!)
      return true
    } catch (error) {
      report(taskWriteFailureCopy(error, 'save'))
      return false
    }
  }

  const lane = () => {
    const edit = editing()
    return edit ? laneFor(openTask()!.lifecycleState) : undefined
  }
  const activeState = () => {
    const state = openTask()?.lifecycleState
    return (
      state === 'created' || state === 'queued' || state === 'in_progress' || state === 'in_review'
    )
  }

  return (
    <Sheet
      open={sheetOpen()}
      onOpenChange={(open) => {
        if (!open) requestClose()
      }}
    >
      <SheetContent
        side="end"
        closeLabel={props.mode === 'create' ? 'Close new task' : 'Close task'}
        restoreFocusRef={() =>
          restoreFocusTarget?.isConnected && restoreFocusTarget !== document.body
            ? restoreFocusTarget
            : props.returnFocus?.()
        }
        onCloseAutoFocus={(event) => {
          // Kobalte has finished closing the dialog and restored the background.
          // A stale dispatch after the board swapped this panel for another
          // task must not run: it would clear the newer panel's selection.
          if (disposed) return
          if (!closePending()) return
          setClosePending(false)
          // Release the captured background before the shared focus
          // restoration reads it: a lingering aria-hidden would suppress focus
          // return. The ownership guard excludes this closing dialog and
          // anything nested inside it (the archive confirmation), so a second
          // overlay present during the close keeps the background it is
          // hiding — and keeps focus, since the shared restoration refuses to
          // move focus while another overlay is up.
          if (typeof document !== 'undefined') {
            const content =
              event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
            restoreDialogBackgroundState({
              element: frameElement?.isConnected ? frameElement : undefined,
              body: document.body,
              captured: capturedBackground,
              capturedWhileOtherModalOpen,
              hasOtherModal: () => hasVisibleModal(document, content),
            })
          }
          props.onClose()
        }}
      >
        <SheetHeader>
          <SheetTitle>
            {props.mode === 'create' ? 'New task' : readOnly() ? 'Task' : 'Edit task'}
          </SheetTitle>
          <SheetDescription>
            <Show
              when={!gone() && lane()}
              fallback={
                gone() === 'archived'
                  ? 'Archived. Copy what you need.'
                  : gone()
                    ? 'No longer available. Copy what you need.'
                    : 'New tasks start in Planned.'
              }
            >
              {(current) => (
                <span class="conventional-task-panel__state">
                  <Badge variant="subtle">{current().label}</Badge>
                  <span class="min-w-0">
                    {readOnly()
                      ? 'You can view this task, not change it.'
                      : 'Changes apply when you save.'}
                  </span>
                </span>
              )}
            </Show>
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <form
            id="task-panel-form"
            class="conventional-task-panel"
            novalidate
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <FormField label="Title" error={titleError()}>
              <Input
                name="title"
                value={title()}
                maxlength={TITLE_LIMIT}
                placeholder={
                  openTask()?.unopened
                    ? SEALED_TEXT_PLACEHOLDERS['task-title']
                    : 'What needs doing?'
                }
                disabled={fieldsDisabled()}
                aria-invalid={titleError() ? 'true' : undefined}
                // The sheet's first-control focus selects a filled text field.
                // The title is a short label, not a value to replace wholesale:
                // keep the caret at the end of it instead.
                onFocus={(event) => {
                  const field = event.currentTarget
                  requestAnimationFrame(() => {
                    if (
                      field === document.activeElement &&
                      field.selectionStart !== field.selectionEnd
                    ) {
                      const end = field.value.length
                      field.setSelectionRange(end, end)
                    }
                  })
                }}
                onInput={(event) => {
                  setTitle(event.currentTarget.value)
                  if (titleError()) setTitleError(undefined)
                }}
              />
            </FormField>
            <FormField label="Description">
              <Textarea
                name="objective"
                rows={5}
                maxlength={OBJECTIVE_LIMIT}
                placeholder={
                  openTask()?.unopened
                    ? SEALED_TEXT_PLACEHOLDERS['task-objective']
                    : base().sealedObjective && !base().objective
                      ? 'Replace linked content with plain text…'
                      : 'What should be done, and how will you know it is done?'
                }
                value={objective()}
                disabled={fieldsDisabled()}
                onInput={(event) => setObjective(event.currentTarget.value)}
              />
            </FormField>
            <div class="conventional-task-panel__grid">
              <PickerField
                label="Type"
                value={kind() ?? 'feature'}
                options={kindPickerOptions}
                disabled={fieldsDisabled()}
                onChange={(value) => setKind(value as TaskSummary['kind'])}
              />
              <PickerField
                label="Priority"
                value={priority()}
                options={priorityPickerOptions}
                disabled={fieldsDisabled()}
                onChange={(value) => setPriority(value as TaskSummary['priority'])}
              />
            </div>
            <Show when={!editing() && editableProjects()}>
              <PickerField
                label="Project"
                value={projectId() ?? NONE}
                options={projectOptions()}
                disabled={fieldsDisabled()}
                onChange={(value) => setProjectId(value || null)}
              />
            </Show>
            <Show when={editing()}>
              <div class="conventional-task-panel__grid">
                <PickerField
                  label="Project"
                  value={projectId() ?? NONE}
                  options={projectOptions()}
                  disabled={fieldsDisabled()}
                  onChange={(value) => setProjectId(value || null)}
                />
                <PickerField
                  label="Agent"
                  value={agentId() ?? NONE}
                  options={agentOptions()}
                  disabled={fieldsDisabled()}
                  onChange={(value) => setAgentId(value || null)}
                />
              </div>
              <FormField label="Dependencies" group>
                <div class="conventional-task-panel__dependencies">
                  <Input
                    type="search"
                    placeholder="Search tasks…"
                    aria-label="Search tasks to link as dependencies"
                    value={dependencyQuery()}
                    disabled={fieldsDisabled()}
                    // Enter in a form's field submits it: a search would save and close the panel.
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') event.preventDefault()
                    }}
                    onInput={(event) => setDependencyQuery(event.currentTarget.value)}
                  />
                  <ul class="conventional-dependency-results">
                    <For each={dependencyRows()}>
                      {(entry) => {
                        const linked = () => dependencyIds().includes(entry.item().id)
                        return (
                          <li>
                            <Button
                              type="button"
                              variant={linked() ? 'subtle' : 'ghost'}
                              size="sm"
                              class="w-full justify-start"
                              aria-pressed={linked() ? 'true' : 'false'}
                              disabled={fieldsDisabled()}
                              onClick={() => toggleDependency(entry.item().id)}
                            >
                              <Show when={linked()} fallback={<Plus aria-hidden="true" />}>
                                <Check aria-hidden="true" />
                              </Show>
                              <span class="truncate" title={entry.item().title}>
                                {entry.item().title}
                              </span>
                            </Button>
                          </li>
                        )
                      }}
                    </For>
                    <Show when={dependencyCandidates().length > dependencyRows().length}>
                      <li class="conventional-dependency-results__empty">Search to find more.</li>
                    </Show>
                    <Show when={!dependencyCandidates().length}>
                      <li class="conventional-dependency-results__empty">
                        {dependencyQuery().trim()
                          ? 'No matching tasks.'
                          : 'No other tasks to depend on yet.'}
                      </li>
                    </Show>
                  </ul>
                </div>
              </FormField>
              <Show when={openTask()?.execution} keyed>
                {(execution) => (
                  <FormField label="Execution" group>
                    <ul class="conventional-task-panel__executions">
                      <For each={execution.attempts}>
                        {(attempt) => (
                          <li
                            title={
                              attempt.runtimeNodeId !== undefined
                                ? attempt.runtimeNodeId
                                : undefined
                            }
                          >
                            {describeExecutionAttempt(attempt)}
                          </li>
                        )}
                      </For>
                    </ul>
                  </FormField>
                )}
              </Show>
            </Show>
          </form>
          <Show when={!gone() && editing()}>
            {(edit) => (
              <TaskActions>
                <Show when={openTask()!.lifecycleState === 'in_review'}>
                  <p class="conventional-task-panel__note">Waiting on review.</p>
                </Show>
                <div class="conventional-task-panel__action-row">
                  <Show when={!readOnly() && openTask()!.lifecycleState === 'created'}>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      disabled={fieldsDisabled()}
                      onClick={() => void runLifecycle(edit().onQueue)}
                    >
                      <Play aria-hidden="true" />
                      Start
                    </Button>
                  </Show>
                  <Show when={!readOnly() && openTask()!.lifecycleState === 'queued'}>
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      disabled={fieldsDisabled()}
                      onClick={() => void runLifecycle(edit().onStart)}
                    >
                      <Play aria-hidden="true" />
                      Begin work
                    </Button>
                  </Show>
                  <Show when={!readOnly() && openTask()!.lifecycleState === 'in_progress'}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={fieldsDisabled()}
                      onClick={() => void runLifecycle(edit().onReview)}
                    >
                      <Send aria-hidden="true" />
                      Submit for review
                    </Button>
                  </Show>
                  <Show when={!readOnly() && activeState()}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={fieldsDisabled()}
                      onClick={() => void runLifecycle(edit().onComplete)}
                    >
                      <CheckCircle2 aria-hidden="true" />
                      Complete
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={fieldsDisabled()}
                      onClick={() => void runLifecycle(edit().onCancel)}
                    >
                      <Square aria-hidden="true" />
                      Cancel task
                    </Button>
                  </Show>
                  <Show when={!readOnly() && taskReopenTarget(openTask()!)}>
                    {(target) => (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={fieldsDisabled()}
                        onClick={() =>
                          void runLifecycle(
                            target() === 'in_review' ? edit().onReview : edit().onQueue
                          )
                        }
                      >
                        <RotateCcw aria-hidden="true" />
                        Reopen
                      </Button>
                    )}
                  </Show>
                  {/* Opening one the task does not have yet links it, which is a change. */}
                  <Show when={!readOnly() || openTask()!.conversation.channelId}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => edit().onOpenConversation(openTask()!)}
                    >
                      <MessageCircle aria-hidden="true" />
                      Open conversation
                    </Button>
                  </Show>
                </div>
              </TaskActions>
            )}
          </Show>
        </SheetBody>
        <SheetFooter>
          <Show when={!gone() && !readOnly() && editing()}>
            {(edit) => (
              <AlertDialog>
                <AlertDialogTrigger
                  as={Button}
                  type="button"
                  variant="ghost"
                  size="sm"
                  class="me-auto"
                  disabled={fieldsDisabled()}
                >
                  <Archive aria-hidden="true" />
                  Archive
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Archive this task?</AlertDialogTitle>
                    <AlertDialogDescription class="wrap-anywhere">
                      “{openTask()!.title}” leaves the board. Archived tasks cannot be moved back.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel as={Button} type="button" variant="outline">
                      Keep task
                    </AlertDialogCancel>
                    <AlertDialogAction
                      as={Button}
                      type="button"
                      variant="destructive"
                      onClick={() => {
                        setArchiving(true)
                        void runLifecycle(edit().onArchive).then((done) => {
                          if (done) requestClose()
                          else setArchiving(false)
                        })
                      }}
                    >
                      Archive
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </Show>
          <Show when={props.mode === 'edit' && dirty()}>
            <span class="conventional-task-panel__unsaved" role="status">
              Unsaved changes
            </span>
          </Show>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving()}
            onClick={requestClose}
          >
            {readOnly() ? 'Close' : 'Cancel'}
          </Button>
          <Show when={!readOnly()}>
            <Button type="submit" size="sm" form="task-panel-form" disabled={!canSave()}>
              <Show when={props.mode === 'create' && saving()}>
                <Spinner size="inline" label={false} />
              </Show>
              {props.mode === 'create' ? 'Create task' : 'Save'}
            </Button>
          </Show>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
