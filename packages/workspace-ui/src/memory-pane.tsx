// Workspace settings › Memory (ADR 0012). Lists the authorized workspace's
// memory notes, adds/edits/deletes them, resolves agent proposals, and owns
// the per-workspace launch-injection switch. Every mutation goes through the
// desktop store's trusted command family; without a desktop shell the pane
// renders its typed unavailable state instead of fixture data.
import { focusWithAttentionOnMount } from './focus-attention'
import { focusWhenDrawn, keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import type { WorkspaceMemoryEntry } from '@adea-ai/types'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { SettingsRow, SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@adea-ai/ui/components/ui/empty'
import { FormField } from '@adea-ai/ui/components/ui/field'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Textarea } from '@adea-ai/ui/components/ui/textarea'
import { Pencil, Trash2 } from '@lucide/solid'
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'

import {
  MEMORY_ENTRY_MAX_CHARS,
  MEMORY_UNAVAILABLE_COPY,
  memoryDateLabel,
  memoryDraftError,
  memoryErrorCode,
  memoryErrorMessage,
  memoryErrorNeedsRefresh,
  memoryOriginDetail,
  memorySourceLabel,
  memoryView,
  type MemoryErrorCode,
  type MemoryView,
} from './memory-model'
import type { WorkspaceMemoryService } from './platform'

type LoadState =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'ready'; view: MemoryView }>
  | Readonly<{ kind: 'refused'; code: MemoryErrorCode }>

function MemoryPane(props: { service?: WorkspaceMemoryService; workspaceId: string }) {
  return (
    <Show
      when={props.service}
      fallback={
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Memory is unavailable here</EmptyTitle>
            <EmptyDescription role="status">{MEMORY_UNAVAILABLE_COPY}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      }
    >
      {(service) => <MemoryManager service={service()} workspaceId={props.workspaceId} />}
    </Show>
  )
}

/** The start of a note, so its buttons say which note they act on. */
const excerpt = (entry: WorkspaceMemoryEntry) =>
  entry.text.length > 60 ? `${entry.text.slice(0, 60).trimEnd()}…` : entry.text

function MemoryManager(props: { service: WorkspaceMemoryService; workspaceId: string }) {
  const [state, setState] = createSignal<LoadState>({ kind: 'loading' })
  const [draft, setDraft] = createSignal('')
  const [draftTouched, setDraftTouched] = createSignal(false)
  const [busy, markBusy] = createSignal(false)
  const setBusy = keepFocusWhile(markBusy, () => noteField)
  const [notice, setNotice] = createSignal<string | null>(null)
  createNoticeToast(notice, { key: 'memory-pane' })
  createNoticeToast(
    () => {
      const current = state()
      const unreadable = current.kind === 'ready' ? current.view.unreadable : 0
      return (
        unreadable > 0 &&
        `${String(unreadable)} memory ${unreadable === 1 ? 'note' : 'notes'} could not be read on this computer and ${unreadable === 1 ? 'is' : 'are'} not used.`
      )
    },
    { key: 'memory-pane-unreadable', tone: 'warning' }
  )
  const [editing, setEditing] = createSignal<{ id: string; text: string } | null>(null)
  let noteField: HTMLTextAreaElement | undefined
  let disposed = false
  let request = 0
  onCleanup(() => {
    disposed = true
  })

  async function refresh() {
    const current = ++request
    try {
      const snapshot = await props.service.list(props.workspaceId)
      if (disposed || current !== request) return
      setState({ kind: 'ready', view: memoryView(snapshot, props.workspaceId) })
    } catch (error) {
      if (disposed || current !== request) return
      setState({ kind: 'refused', code: memoryErrorCode(error) })
    }
  }

  createEffect(
    () => props.workspaceId,
    () => {
      setState({ kind: 'loading' })
      setEditing(null)
      setNotice(null)
      void refresh()
    }
  )

  async function mutate(run: () => Promise<unknown>, success?: () => void) {
    if (busy()) return
    setBusy(true)
    setNotice(null)
    try {
      await run()
      success?.()
      await refresh()
    } catch (error) {
      const code = memoryErrorCode(error)
      if (!disposed) setNotice(memoryErrorMessage(code))
      if (memoryErrorNeedsRefresh(code)) await refresh()
    } finally {
      if (!disposed) setBusy(false)
    }
  }

  const draftError = () => (draftTouched() ? memoryDraftError(draft()) : undefined)

  function addNote() {
    setDraftTouched(true)
    if (memoryDraftError(draft())) return
    void mutate(
      () => props.service.create({ workspaceId: props.workspaceId, text: draft().trim() }),
      () => {
        setDraft('')
        setDraftTouched(false)
      }
    )
  }

  const stopEditing = (entryId: string) => {
    setEditing(null)
    focusWhenDrawn(() =>
      document.querySelector<HTMLElement>(`[data-memory-edit="${CSS.escape(entryId)}"]`)
    )
  }

  function saveEdit(entry: WorkspaceMemoryEntry) {
    const current = editing()
    if (!current || memoryDraftError(current.text)) return
    void mutate(
      () =>
        props.service.update({
          workspaceId: props.workspaceId,
          entryId: entry.id,
          expectedRevision: entry.revision,
          text: current.text.trim(),
        }),
      () => stopEditing(entry.id)
    )
  }

  function entryRef(entry: WorkspaceMemoryEntry) {
    return {
      workspaceId: props.workspaceId,
      entryId: entry.id,
      expectedRevision: entry.revision,
    }
  }

  return (
    <Show
      when={state().kind !== 'refused'}
      fallback={
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Memory is unavailable</EmptyTitle>
            <EmptyDescription role="status">
              {memoryErrorMessage(
                (state() as { code: MemoryErrorCode }).code ?? 'memory_unavailable'
              )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      }
    >
      <div class="flex min-w-0 flex-col gap-4">
        <Show
          when={state().kind === 'ready' ? (state() as { view: MemoryView }).view : undefined}
          fallback={<LoadingBar label="Loading memory" />}
        >
          {(view) => (
            <>
              <SettingsSection title="Sessions">
                <SettingsRow
                  label="Use memory in new agent sessions"
                  help="Agents start with these notes."
                >
                  <Switch
                    checked={view().injectionEnabled}
                    disabled={busy()}
                    onChange={() =>
                      void mutate(() =>
                        props.service.setInjectionEnabled({
                          workspaceId: props.workspaceId,
                          enabled: !view().injectionEnabled,
                        })
                      )
                    }
                    aria-label="Use memory in new agent sessions"
                    children={false}
                  />
                </SettingsRow>
              </SettingsSection>

              <SettingsSection title="Add a note" bodyLayout="content">
                <div class="flex min-w-0 flex-col gap-3">
                  <FormField
                    label="New note"
                    hint={`Plain text, up to ${String(MEMORY_ENTRY_MAX_CHARS)} characters. Stored encrypted on this computer.`}
                    error={draftError()}
                  >
                    <Textarea
                      ref={(element) => (noteField = element)}
                      name="memory-note"
                      rows={3}
                      class="field-sizing-fixed"
                      maxlength={MEMORY_ENTRY_MAX_CHARS}
                      value={draft()}
                      placeholder="For example: this project uses bun, never npm."
                      disabled={busy()}
                      aria-invalid={draftError() ? 'true' : undefined}
                      onInput={(event) => setDraft(event.currentTarget.value)}
                      onBlur={() => setDraftTouched(draft().length > 0)}
                    />
                  </FormField>
                  <div class="flex justify-end gap-2">
                    <Button type="button" disabled={busy()} onClick={addNote}>
                      Add note
                    </Button>
                  </div>
                </div>
              </SettingsSection>

              <Show when={view().pending.length > 0}>
                <ItemGroup label="Proposed by agents" listLabel="Pending memory proposals">
                  <For each={view().pending}>
                    {(entry) => (
                      <ItemGroupEntry
                        variant="outline"
                        trailing={
                          <>
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy()}
                              aria-label={`Accept proposal from ${memoryDateLabel(entry.createdAt)}: ${excerpt(entry)}`}
                              onClick={() =>
                                void mutate(() => props.service.acceptProposal(entryRef(entry)))
                              }
                            >
                              Accept
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy()}
                              aria-label={`Reject proposal from ${memoryDateLabel(entry.createdAt)}: ${excerpt(entry)}`}
                              onClick={() =>
                                void mutate(() => props.service.rejectProposal(entryRef(entry)))
                              }
                            >
                              Reject
                            </Button>
                          </>
                        }
                      >
                        <p class="min-w-0 text-sm leading-snug wrap-anywhere whitespace-pre-wrap">
                          {entry.text}
                        </p>
                        <EntryMeta entry={entry} pending />
                      </ItemGroupEntry>
                    )}
                  </For>
                </ItemGroup>
              </Show>

              <Show
                when={view().active.length > 0}
                fallback={
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>No memory yet</EmptyTitle>
                      <EmptyDescription>Notes here are given to agents.</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                }
              >
                <ItemGroup label="Memory" listLabel="Workspace memory notes">
                  <For each={view().active}>
                    {(entry) => (
                      <ItemGroupEntry
                        variant="outline"
                        trailing={
                          <Show when={editing()?.id !== entry.id}>
                            <ActionButton
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Edit note: ${excerpt(entry)}`}
                              data-memory-edit={entry.id}
                              tooltip="Edit note"
                              disabled={busy()}
                              onClick={() => setEditing({ id: entry.id, text: entry.text })}
                            >
                              <Pencil aria-hidden="true" />
                            </ActionButton>
                            <ActionButton
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Delete note: ${excerpt(entry)}`}
                              tooltip="Delete note"
                              disabled={busy()}
                              onClick={() =>
                                void mutate(() => props.service.remove(entryRef(entry)))
                              }
                            >
                              <Trash2 aria-hidden="true" />
                            </ActionButton>
                          </Show>
                        }
                      >
                        <Show
                          when={editing()?.id === entry.id ? editing() : undefined}
                          fallback={
                            <p class="min-w-0 text-sm leading-snug wrap-anywhere whitespace-pre-wrap">
                              {entry.text}
                            </p>
                          }
                        >
                          {(current) => (
                            <div class="flex min-w-0 flex-col gap-3">
                              <FormField label="Edit note" error={memoryDraftError(current().text)}>
                                <Textarea
                                  ref={focusWithAttentionOnMount}
                                  name="memory-note-edit"
                                  rows={3}
                                  class="field-sizing-fixed"
                                  maxlength={MEMORY_ENTRY_MAX_CHARS}
                                  value={current().text}
                                  disabled={busy()}
                                  aria-invalid={
                                    memoryDraftError(current().text) ? 'true' : undefined
                                  }
                                  onInput={(event) =>
                                    setEditing({ id: entry.id, text: event.currentTarget.value })
                                  }
                                />
                              </FormField>
                              <div class="flex justify-end gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={busy()}
                                  onClick={() => stopEditing(entry.id)}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={busy() || Boolean(memoryDraftError(current().text))}
                                  onClick={() => saveEdit(entry)}
                                >
                                  Save
                                </Button>
                              </div>
                            </div>
                          )}
                        </Show>
                        <EntryMeta entry={entry} />
                      </ItemGroupEntry>
                    )}
                  </For>
                </ItemGroup>
              </Show>
            </>
          )}
        </Show>
      </div>
    </Show>
  )
}

function EntryMeta(props: { entry: WorkspaceMemoryEntry; pending?: boolean }) {
  return (
    <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <Badge variant={props.entry.source === 'agent' ? 'info' : 'secondary'} size="sm">
        {memorySourceLabel(props.entry)}
      </Badge>
      <Show when={props.pending}>
        <Badge variant="warning" size="sm">
          Pending
        </Badge>
      </Show>
      <span>{memoryDateLabel(props.entry.updatedAt)}</span>
      <Show when={memoryOriginDetail(props.entry)}>
        {(detail) => <span data-memory-origin>{detail()}</span>}
      </Show>
    </div>
  )
}

export default MemoryPane
