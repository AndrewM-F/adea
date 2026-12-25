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
import { createSignal, For, onCleanup, onSettled, Show, untrack } from 'solid-js'

import { createClientRequestId } from './request-id'
import { deviceDateFormat } from './device-date-format'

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

/** "today", "Dec 12", or "Dec 12, 2025" for another year. */
export function memoryDate(iso: string, now = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  if (date.toDateString() === now.toDateString()) return 'today'
  return (date.getFullYear() === now.getFullYear() ? DAY : DAY_YEAR)().format(date)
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
  const source = entry.source
  const origin = !source
    ? 'Source not recorded'
    : !source.available
      ? 'Source no longer available'
      : source.kind === 'user'
        ? `You told ${agentName}`
        : source.kind === 'message'
          ? 'Saved from a message'
          : source.kind === 'task'
            ? `From task ${source.title ?? ''}`.trim()
            : source.title
              ? `From chat ${source.title}`
              : `From your chat with ${agentName}`
  const day = memoryDate(entry.createdAt, now)
  return day ? `${origin} · ${day}` : origin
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

export function AgentMemorySection(props: {
  agent: AgentSummary
  service: AgentMemoryService
  /** Hands the form around this section a check for edits it has not saved yet. */
  onUnsaved?: (check: () => boolean) => void
}) {
  const [view, setView] = createSignal<AgentMemoryView>()
  const [draft, setDraft] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  const [editing, setEditing] = createSignal<string>()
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
  const run = async (work: () => Promise<AgentMemoryView>, edited?: ApiAgentMemoryEntry) => {
    setBusy(true)
    setFailed(undefined)
    try {
      const next = await work()
      if (alive) setView(next)
      return true
    } catch {
      // The facts may have changed elsewhere since they were read: the next try needs the revision
      // they are at now, or it is refused the same way.
      const latest = untrack(view)
        ? await props.service.list(agentId()).catch(() => undefined)
        : undefined
      if (!alive) return false
      if (latest) setView(latest)
      const now = [...(latest?.proposals ?? []), ...(latest?.memory ?? [])].find(
        (entry) => entry.id === edited?.id
      )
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
  const unsaved = () => {
    const entry = [...(view()?.proposals ?? []), ...(view()?.memory ?? [])].find(
      (candidate) => candidate.id === editing()
    )
    return Boolean(draft().trim()) || (entry !== undefined && editText().trim() !== entry.text)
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
    setEditing(undefined)
    focusWhenDrawn(
      () =>
        document.querySelector<HTMLElement>(`[data-memory-edit="${CSS.escape(entryId)}"]`) ??
        addButton
    )
  }
  const startEdit = (entry: ApiAgentMemoryEntry) => {
    setEditText(entry.text)
    setOpenedText(entry.text)
    setEditing(entry.id)
  }
  /** Applies the edit at the revision shown: a proposal is saved as edited, a fact is replaced. */
  const saveEdit = async (entry: ApiAgentMemoryEntry) => {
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
    if (revision === undefined) return
    void run(() =>
      props.service.review(agentId(), entry.id, { decision, expectedRevision: revision })
    )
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
  const body = (entry: ApiAgentMemoryEntry) => (
    <Show when={editing() !== entry.id} fallback={editor(entry)}>
      <Show
        when={!entry.unreadable}
        fallback={<p class="text-muted-foreground min-w-0 text-sm">{UNREADABLE_COPY}</p>}
      >
        <p class="min-w-0 text-sm break-words whitespace-pre-wrap">{entry.text}</p>
      </Show>
      <ItemDescription>{memorySourceLine(entry, props.agent.name)}</ItemDescription>
    </Show>
  )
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
                    {(entry) => (
                      <ItemGroupEntry
                        stackTrailing
                        media={<Sparkles aria-hidden="true" />}
                        trailing={
                          <Show when={editing() !== entry.id && entry.revision !== undefined}>
                            <Show when={!entry.unreadable}>
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                aria-label={`Edit: ${excerpt(entry)}`}
                                data-memory-edit={entry.id}
                                disabled={busy()}
                                onClick={() => startEdit(entry)}
                              >
                                Edit
                              </Button>
                            </Show>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              aria-label={`Reject: ${excerpt(entry)}`}
                              disabled={busy()}
                              onClick={() => reviewEntry(entry, 'reject')}
                            >
                              Reject
                            </Button>
                            {/* Only text the person could read is ever saved as reviewed. */}
                            <Show when={!entry.unreadable}>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                aria-label={`Save: ${excerpt(entry)}`}
                                disabled={busy()}
                                onClick={() => reviewEntry(entry, 'accept')}
                              >
                                Save
                              </Button>
                            </Show>
                          </Show>
                        }
                      >
                        {body(entry)}
                      </ItemGroupEntry>
                    )}
                  </For>
                </ItemGroup>
              </div>
            </Show>
            <div class="flex min-w-0 flex-col gap-2">
              <h3 class="truncate text-sm font-medium">{`What ${props.agent.name} knows`}</h3>
              <Show when={current().memory.length}>
                <ItemGroup listLabel={`What ${props.agent.name} knows`}>
                  <For each={current().memory}>
                    {(entry) => (
                      <ItemGroupEntry
                        trailing={
                          <Show when={editing() !== entry.id}>
                            <Show when={entry.revision !== undefined && !entry.unreadable}>
                              <ActionButton
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                aria-label={`Edit: ${excerpt(entry)}`}
                                data-memory-edit={entry.id}
                                tooltip="Edit"
                                disabled={busy()}
                                onClick={() => startEdit(entry)}
                              >
                                <Pencil aria-hidden="true" />
                              </ActionButton>
                            </Show>
                            <ActionButton
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={`Forget: ${excerpt(entry)}`}
                              tooltip="Forget"
                              disabled={busy()}
                              onClick={() =>
                                void run(() => props.service.forget(agentId(), entry.id))
                              }
                            >
                              <Trash2 aria-hidden="true" />
                            </ActionButton>
                          </Show>
                        }
                      >
                        {body(entry)}
                      </ItemGroupEntry>
                    )}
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
