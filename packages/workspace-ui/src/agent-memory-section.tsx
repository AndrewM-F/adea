// An Agent's memory, in its Customize dialog (#440): the facts it keeps with where each came from,
// the facts it proposed that wait for the person's review, and Reset. A fact is given to the Agent
// in every one of its conversations and in no other Agent's; a proposal is given to none until the
// person saves it. Shown only for an Agent that keeps memory (`keepsMemory`); its conversations'
// transcripts stay separate whatever is saved here.
import { focusWithAttentionOnMount } from './focus-attention'
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { ApiAgentMemoryEntry, ApiAgentMemoryReview } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { createNoticeToast, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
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
import { Button } from '@adea-ai/ui/components/ui/button'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ItemDescription, ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Pencil, Plus, Sparkles, Trash2 } from '@lucide/solid'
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
import { deviceTimeZone } from '@adea-ai/state/device-time-zone'

import { createClientRequestId } from './request-id'
import { deviceDateFormat } from './device-date-format'
import { findMemoryEntry, reconcileAgentMemoryView } from './agent-memory-projection'

/** The longest fact one Agent keeps, as the store bounds it. */
export const AGENT_MEMORY_TEXT_MAX = 2_000

/** An Agent's facts and the proposals waiting for review. */
export type AgentMemoryView = Readonly<{
  memory: readonly ApiAgentMemoryEntry[]
  proposals: readonly ApiAgentMemoryEntry[]
}>

/** What the section needs of the workspace's client. */
export type AgentMemoryService = Readonly<{
  list(agentId: string): Promise<AgentMemoryView>
  save(agentId: string, text: string, requestId: string): Promise<AgentMemoryView>
  forget(agentId: string, entryId: string): Promise<AgentMemoryView>
  edit(
    agentId: string,
    entryId: string,
    text: string,
    expectedRevision: number
  ): Promise<AgentMemoryView>
  review(agentId: string, entryId: string, review: ApiAgentMemoryReview): Promise<AgentMemoryView>
  reset(agentId: string): Promise<AgentMemoryView>
}>

const DAY = deviceDateFormat('memory-day', { month: 'short', day: 'numeric' }, 'en-US')
const DAY_YEAR = deviceDateFormat(
  'memory-day-year',
  {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  },
  'en-US'
)

const MEMORY_DAY_LABEL_CACHE_MAX = 2_048
const memoryDayLabels = new Map<string, string>()
let memoryDayLabelsZone: string | undefined
const sameLocalDay = (left: Date, right: Date) =>
  left.getFullYear() === right.getFullYear() &&
  left.getMonth() === right.getMonth() &&
  left.getDate() === right.getDate()

const memoryDayKey = () => {
  const now = new Date()
  return `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`
}

function memoryDateOf(
  date: Date,
  now: Date,
  labels: Map<string, string>,
  day: Intl.DateTimeFormat,
  dayYear: Intl.DateTimeFormat
): string {
  if (Number.isNaN(date.getTime())) return ''
  if (sameLocalDay(date, now)) return 'today'
  const sameYear = date.getFullYear() === now.getFullYear()
  const key = `${sameYear ? 'y' : 'Y'}${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
  const cached = labels.get(key)
  if (cached !== undefined) return cached
  if (labels.size >= MEMORY_DAY_LABEL_CACHE_MAX) labels.clear()
  const label = (sameYear ? day : dayYear).format(date)
  labels.set(key, label)
  return label
}

/** "today", "Dec 12", or "Dec 12, 2025" for another year. */
export function memoryDate(iso: string, now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  if (sameLocalDay(date, now)) return 'today'
  const zone = deviceTimeZone()
  if (memoryDayLabelsZone !== zone) {
    memoryDayLabelsZone = zone
    memoryDayLabels.clear()
  }
  return memoryDateOf(date, now, memoryDayLabels, DAY(), DAY_YEAR())
}

function memorySourceOrigin(entry: ApiAgentMemoryEntry, agentName: string): string {
  const source = entry.source
  if (!source) return 'Source not recorded'
  if (!source.available) return 'Source no longer available'
  if (source.kind === 'user') return `You told ${agentName}`
  if (source.kind === 'message') return 'Saved from a message'
  if (source.kind === 'task') return `From task ${source.title ?? ''}`.trim()
  return source.title ? `From chat ${source.title}` : `From your chat with ${agentName}`
}

function memorySourceLineOf(
  entry: ApiAgentMemoryEntry,
  agentName: string,
  now: Date,
  labels: Map<string, string>,
  day: Intl.DateTimeFormat,
  dayYear: Intl.DateTimeFormat
): string {
  const origin = memorySourceOrigin(entry, agentName)
  const date = new Date(entry.createdAt)
  const dayLabel = memoryDateOf(date, now, labels, day, dayYear)
  return dayLabel ? `${origin} · ${dayLabel}` : origin
}

/**
 * Where a fact came from, in one line: its kind and, while it still opens, its title, then the
 * day. A source that no longer opens says so and shows nothing of what it was.
 */
export function memorySourceLine(
  entry: ApiAgentMemoryEntry,
  agentName: string,
  now = new Date()
): string {
  const origin = memorySourceOrigin(entry, agentName)
  const dayLabel = memoryDate(entry.createdAt, now)
  return dayLabel ? `${origin} · ${dayLabel}` : origin
}

/** A signed-in workspace's fact this session cannot open until its relay is approved. */
export const UNREADABLE_COPY = 'Can’t be read on this device'

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** The start of a fact, so its buttons say which fact they act on. */
const excerpt = (entry: ApiAgentMemoryEntry) =>
  entry.unreadable
    ? UNREADABLE_COPY
    : entry.text.length > 60
      ? `${entry.text.slice(0, 60).trimEnd()}…`
      : entry.text

const setNativeActionState = (button: HTMLButtonElement, disabled: boolean) => {
  if (button.disabled !== disabled) button.disabled = disabled
}

const setActionState = (button: HTMLButtonElement, disabled: boolean) => {
  if (disabled) {
    if (button.getAttribute('aria-disabled') !== 'true') {
      button.setAttribute('aria-disabled', 'true')
      // The ActionButton's tooltip stays hoverable while its action is disabled.
      if (!button.classList.contains('aria-disabled:pointer-events-auto'))
        button.classList.add('aria-disabled:pointer-events-auto')
    }
  } else if (button.hasAttribute('aria-disabled')) {
    button.removeAttribute('aria-disabled')
  }
}

export function AgentMemorySection(props: {
  agent: AgentSummary
  service: AgentMemoryService
  /** Hands the form around this section a check for edits it has not saved yet. */
  onUnsaved?: (check: () => boolean) => void
}) {
  const [view, setView] = createSignal<AgentMemoryView>()
  const [draft, setDraft] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  const [editingId, setEditingId] = createSignal<string>()
  // A signal per row: selecting one fact to edit must not wake every other row's controls.
  const editingSignals = new Map<string, (editing: boolean) => void>()
  const setEditingRow = (id: string, editing: boolean) => editingSignals.get(id)?.(editing)
  const [editText, setEditText] = createSignal('')
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy, () => addButton)
  let addButton: HTMLButtonElement | undefined
  // The text the editor opened on: the entry's own differs once it changed elsewhere.
  const [openedText, setOpenedText] = createSignal('')
  const [failed, setFailed] = createSignal<string>()
  createNoticeToast(failed, { key: 'agent-memory-error' })
  // One key per unchanged draft, so a retry after a lost answer saves the fact once.
  let requestId = createClientRequestId()
  let alive = true
  onCleanup(() => (alive = false))
  const [dayKey, setDayKey] = createSignal(memoryDayKey())
  const presentation = createMemo(() => {
    dayKey()
    return {
      now: new Date(),
      agentName: props.agent.name,
      day: DAY(),
      dayYear: DAY_YEAR(),
      labels: new Map<string, string>(),
      lines: new WeakMap<ApiAgentMemoryEntry, string>(),
    }
  })
  const sourceLine = (entry: ApiAgentMemoryEntry) => {
    const context = presentation()
    let line = context.lines.get(entry)
    if (line === undefined) {
      line = memorySourceLineOf(
        entry,
        context.agentName,
        context.now,
        context.labels,
        context.day,
        context.dayYear
      )
      context.lines.set(entry, line)
    }
    return line
  }
  const applyView = (next: AgentMemoryView) => {
    setDayKey(memoryDayKey())
    setView((previous) => reconcileAgentMemoryView(previous, next))
  }
  // One effect flips all row actions when busy changes, instead of one busy subscriber per button.
  const nativeRowActions = new Set<HTMLButtonElement>()
  const actionRowActions = new Set<HTMLButtonElement>()
  const registerNativeRowAction = (button: HTMLButtonElement | undefined) => {
    if (!button) return
    nativeRowActions.add(button)
    setNativeActionState(button, untrack(busy))
  }
  const registerRowAction = (button: HTMLButtonElement | undefined) => {
    if (!button) return
    actionRowActions.add(button)
    setActionState(button, untrack(busy))
  }
  createEffect(
    () => busy(),
    (disabled) => {
      for (const button of nativeRowActions) setNativeActionState(button, disabled)
      for (const button of actionRowActions) setActionState(button, disabled)
    }
  )
  const run = async (work: () => Promise<AgentMemoryView>, edited?: ApiAgentMemoryEntry) => {
    setBusy(true)
    setFailed(undefined)
    try {
      const next = await work()
      if (alive) applyView(next)
      return true
    } catch {
      // The facts may have changed elsewhere since they were read: the next try needs the revision
      // they are at now, or it is refused the same way.
      const latest = untrack(view)
        ? await props.service.list(agentId()).catch(() => undefined)
        : undefined
      if (!alive) return false
      if (latest) applyView(latest)
      const now = findMemoryEntry(latest, edited?.id)
      setFailed(
        now && now.text !== edited?.text
          ? 'This fact changed. Check the newer text, then save again.'
          : 'Memory could not be updated. Try again.'
      )
      return false
    } finally {
      if (alive) setBusy(false)
    }
  }
  const agentId = () => props.agent.id
  const load = () => void run(() => props.service.list(agentId()))
  const editingEntry = createMemo(() => {
    const id = editingId()
    return id === undefined ? undefined : findMemoryEntry(view(), id)
  })
  const unsaved = () => {
    if (draft().trim()) return true
    const entry = editingEntry()
    return entry !== undefined && editText().trim() !== entry.text
  }
  onSettled(() => {
    props.onUnsaved?.(unsaved)
    load()
  })
  const save = async () => {
    const text = draft().trim()
    if (!text) return
    if (await run(() => props.service.save(agentId(), text, requestId))) {
      // What was typed since is another fact, not saved yet: it is sent under a key of its own.
      requestId = createClientRequestId()
      if (draft().trim() !== text) return
      setDraft('')
      setAdding(false)
    }
  }
  const stopEditing = (entryId: string) => {
    setEditingRow(entryId, false)
    setEditingId(undefined)
    focusWhenDrawn(
      () =>
        document.querySelector<HTMLElement>(`[data-memory-edit="${CSS.escape(entryId)}"]`) ??
        addButton
    )
  }
  const startEdit = (entry: ApiAgentMemoryEntry) => {
    if (busy()) return
    setEditText(entry.text)
    setOpenedText(entry.text)
    const previous = untrack(editingId)
    if (previous !== undefined && previous !== entry.id) setEditingRow(previous, false)
    setEditingRow(entry.id, true)
    setEditingId(entry.id)
  }
  /** Applies the edit at the revision shown: a proposal is saved as edited, a fact is replaced. */
  const saveEdit = async (entry: ApiAgentMemoryEntry) => {
    if (busy()) return
    const text = editText().trim()
    const revision = entry.revision
    if (!text || revision === undefined) return
    const done = await run(
      () =>
        entry.status === 'pending'
          ? props.service.review(agentId(), entry.id, {
              decision: 'accept',
              expectedRevision: revision,
              ...(text === entry.text ? {} : { text }),
            })
          : props.service.edit(agentId(), entry.id, text, revision),
      entry
    )
    if (done && editText().trim() === text) stopEditing(entry.id)
  }
  const reviewEntry = (entry: ApiAgentMemoryEntry, decision: ApiAgentMemoryReview['decision']) => {
    const revision = entry.revision
    if (busy() || revision === undefined) return
    void run(() =>
      props.service.review(agentId(), entry.id, { decision, expectedRevision: revision })
    )
  }
  const forgetEntry = (entry: ApiAgentMemoryEntry) => {
    if (busy()) return
    void run(() => props.service.forget(agentId(), entry.id))
  }
  const reset = async () => {
    if (await run(() => props.service.reset(agentId())))
      notifySuccess(`${props.agent.name}'s memory was reset`, { key: 'agent-memory-reset' })
  }
  const resetScope = (current: AgentMemoryView) => {
    const facts = plural(current.memory.length, 'fact', 'facts')
    const waiting = current.proposals.length
      ? ` and ${plural(current.proposals.length, 'proposal', 'proposals')} waiting for review`
      : ''
    return `${props.agent.name} forgets ${facts}${waiting}, in all of its chats. Other agents keep their memory. To remove one fact, use Forget.`
  }
  const editor = (entry: ApiAgentMemoryEntry) => (
    <div class="flex min-w-0 flex-col gap-2">
      <Textarea
        ref={focusWithAttentionOnMount}
        rows={2}
        maxlength={AGENT_MEMORY_TEXT_MAX}
        aria-label="Fact"
        value={editText()}
        onInput={(event) => setEditText(event.currentTarget.value)}
      />
      <Show when={entry.text !== openedText()}>
        <p class="text-muted-foreground min-w-0 text-sm break-words whitespace-pre-wrap">
          {`Now: ${entry.unreadable ? UNREADABLE_COPY : entry.text}`}
        </p>
      </Show>
      <div class="flex items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy()}
          onClick={() => stopEditing(entry.id)}
        >
          Cancel
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy() || !editText().trim()}
          onClick={() => void saveEdit(entry)}
        >
          Save
        </Button>
      </div>
    </div>
  )
  const entryBody = (entry: ApiAgentMemoryEntry, isEditing: () => boolean) => {
    const unreadable = entry.unreadable === true
    return (
      <Show when={!isEditing()} fallback={editor(entry)}>
        {unreadable ? (
          <p class="text-muted-foreground min-w-0 text-sm">{UNREADABLE_COPY}</p>
        ) : (
          <p class="min-w-0 text-sm break-words whitespace-pre-wrap">{entry.text}</p>
        )}
        <ItemDescription>{sourceLine(entry)}</ItemDescription>
      </Show>
    )
  }
  return (
    <section class="flex min-w-0 flex-col gap-4" aria-label={`${props.agent.name}'s memory`}>
      <Show
        when={view()}
        fallback={
          <Show
            when={failed()}
            fallback={<LoadingSkeleton label="Loading memory" shape="lines" count={2} />}
          >
            <div>
              <Button type="button" variant="outline" size="sm" onClick={load}>
                Try again
              </Button>
            </div>
          </Show>
        }
      >
        {(current) => (
          <>
            <Show when={current().proposals.length}>
              <div class="flex min-w-0 flex-col gap-2">
                <h3 class="truncate text-sm font-medium">Waiting for your review</h3>
                <ItemGroup listLabel="Waiting for your review">
                  <For each={current().proposals}>
                    {(entry) => {
                      const label = excerpt(entry)
                      const unreadable = entry.unreadable === true
                      const hasRevision = entry.revision !== undefined
                      const canEdit = hasRevision && !unreadable
                      const [isEditing, setRowEditing] = createSignal(
                        untrack(editingId) === entry.id
                      )
                      editingSignals.set(entry.id, setRowEditing)
                      let editButton: HTMLButtonElement | undefined
                      let rejectButton: HTMLButtonElement | undefined
                      let saveButton: HTMLButtonElement | undefined
                      onCleanup(() => {
                        if (editingSignals.get(entry.id) === setRowEditing)
                          editingSignals.delete(entry.id)
                        if (editButton) nativeRowActions.delete(editButton)
                        if (rejectButton) nativeRowActions.delete(rejectButton)
                        if (saveButton) nativeRowActions.delete(saveButton)
                      })
                      return (
                        <ItemGroupEntry
                          stackTrailing
                          media={<Sparkles aria-hidden="true" />}
                          trailing={
                            hasRevision ? (
                              <Show when={!isEditing()}>
                                {canEdit ? (
                                  <Button
                                    ref={(element) => {
                                      if (editButton) nativeRowActions.delete(editButton)
                                      editButton = element
                                      registerNativeRowAction(element)
                                    }}
                                    type="button"
                                    size="xs"
                                    variant="ghost"
                                    aria-label={`Edit: ${label}`}
                                    data-memory-edit={entry.id}
                                    onClick={() => startEdit(entry)}
                                  >
                                    Edit
                                  </Button>
                                ) : null}
                                <Button
                                  ref={(element) => {
                                    if (rejectButton) nativeRowActions.delete(rejectButton)
                                    rejectButton = element
                                    registerNativeRowAction(element)
                                  }}
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  aria-label={`Reject: ${label}`}
                                  onClick={() => reviewEntry(entry, 'reject')}
                                >
                                  Reject
                                </Button>
                                {/* Only text the person could read is ever saved as reviewed. */}
                                {!unreadable ? (
                                  <Button
                                    ref={(element) => {
                                      if (saveButton) nativeRowActions.delete(saveButton)
                                      saveButton = element
                                      registerNativeRowAction(element)
                                    }}
                                    type="button"
                                    size="xs"
                                    variant="outline"
                                    aria-label={`Save: ${label}`}
                                    onClick={() => reviewEntry(entry, 'accept')}
                                  >
                                    Save
                                  </Button>
                                ) : null}
                              </Show>
                            ) : null
                          }
                        >
                          {entryBody(entry, isEditing)}
                        </ItemGroupEntry>
                      )
                    }}
                  </For>
                </ItemGroup>
              </div>
            </Show>
            <div class="flex min-w-0 flex-col gap-2">
              <h3 class="truncate text-sm font-medium">{`What ${props.agent.name} knows`}</h3>
              <Show when={current().memory.length}>
                <ItemGroup listLabel={`What ${props.agent.name} knows`}>
                  <For each={current().memory}>
                    {(entry) => {
                      const label = excerpt(entry)
                      const canEdit = entry.revision !== undefined && !entry.unreadable
                      const [isEditing, setRowEditing] = createSignal(
                        untrack(editingId) === entry.id
                      )
                      editingSignals.set(entry.id, setRowEditing)
                      let editButton: HTMLButtonElement | undefined
                      let forgetButton: HTMLButtonElement | undefined
                      onCleanup(() => {
                        if (editingSignals.get(entry.id) === setRowEditing)
                          editingSignals.delete(entry.id)
                        if (editButton) actionRowActions.delete(editButton)
                        if (forgetButton) actionRowActions.delete(forgetButton)
                      })
                      return (
                        <ItemGroupEntry
                          trailing={
                            <Show when={!isEditing()}>
                              {canEdit ? (
                                <ActionButton
                                  ref={(element) => {
                                    if (editButton) actionRowActions.delete(editButton)
                                    editButton = element
                                    registerRowAction(element)
                                  }}
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={`Edit: ${label}`}
                                  data-memory-edit={entry.id}
                                  tooltip="Edit"
                                  onClick={() => startEdit(entry)}
                                >
                                  <Pencil aria-hidden="true" />
                                </ActionButton>
                              ) : null}
                              <ActionButton
                                ref={(element) => {
                                  if (forgetButton) actionRowActions.delete(forgetButton)
                                  forgetButton = element
                                  registerRowAction(element)
                                }}
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Forget: ${label}`}
                                tooltip="Forget"
                                onClick={() => forgetEntry(entry)}
                              >
                                <Trash2 aria-hidden="true" />
                              </ActionButton>
                            </Show>
                          }
                        >
                          {entryBody(entry, isEditing)}
                        </ItemGroupEntry>
                      )
                    }}
                  </For>
                </ItemGroup>
              </Show>
            </div>
            <Show when={adding()}>
              <FormField label={`Something ${props.agent.name} should remember in every chat`}>
                <Textarea
                  ref={focusWithAttentionOnMount}
                  rows={2}
                  maxlength={AGENT_MEMORY_TEXT_MAX}
                  value={draft()}
                  onInput={(event) => {
                    setDraft(event.currentTarget.value)
                    requestId = createClientRequestId()
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault()
                      void save()
                    }
                  }}
                />
              </FormField>
            </Show>
            <div class="flex flex-wrap items-center gap-2">
              <Show
                when={adding()}
                fallback={
                  <Button
                    ref={(element) => (addButton = element)}
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy()}
                    onClick={() => setAdding(true)}
                  >
                    <Plus aria-hidden="true" />
                    Remember something
                  </Button>
                }
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy() || !draft().trim()}
                  onClick={() => void save()}
                >
                  Remember
                </Button>
              </Show>
              <span class="flex-1" />
              <Show when={current().memory.length || current().proposals.length}>
                <AlertDialog>
                  <AlertDialogTrigger
                    as={Button}
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy()}
                  >
                    Reset memory…
                  </AlertDialogTrigger>
                  <AlertDialogContent class="grid-cols-1">
                    <AlertDialogHeader class="min-w-0">
                      <AlertDialogTitle>
                        <span
                          class="block truncate"
                          title={props.agent.name}
                        >{`Reset ${props.agent.name}'s memory?`}</span>
                      </AlertDialogTitle>
                      <AlertDialogDescription>{resetScope(current())}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel as={Button} type="button" variant="outline">
                        Cancel
                      </AlertDialogCancel>
                      <AlertDialogAction
                        as={Button}
                        type="button"
                        variant="destructive"
                        disabled={busy()}
                        onClick={() => void reset()}
                      >
                        Reset memory
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}
