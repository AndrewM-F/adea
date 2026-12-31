// What an Agent proposed to remember in this conversation, as a card in its main chat (adea#440,
// canvas ChM6Orchestrator): each fact with Reject and Save, at the revision shown. Saving keeps it
// for the Agent's later chats with this person; nothing is kept before. Edit and the full list stay
// in Customize › Memory.
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import { Sparkles } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'

import { agentMemoryDecisions } from './agent-memory-service'
import { reconcileMemoryEntries } from './agent-memory-projection'
import { firstPress } from './first-press'
import {
  UNREADABLE_COPY,
  type AgentMemoryService,
  type AgentMemoryView,
} from './agent-memory-section'

/** The proposals this conversation's turns made; others are reviewed in Customize. */
export function conversationProposals(
  proposals: readonly ApiAgentMemoryEntry[],
  channelId: string
): ApiAgentMemoryEntry[] {
  const matches: ApiAgentMemoryEntry[] = []
  for (let index = 0; index < proposals.length; index += 1) {
    const entry = proposals[index]!
    if (entry.status === 'pending' && entry.source?.channelId === channelId) matches.push(entry)
  }
  return matches
}

export function AgentMemoryReviewCard(props: {
  service: AgentMemoryService
  agentId: string
  agentName: string
  channelId: string
  /** Changes when a turn in this conversation settles, so new proposals are read. */
  refreshKey: string
}) {
  // Every proposal of the Agent, as last read; the card shows the ones of the conversation open now.
  const [read, setRead] = createSignal<readonly ApiAgentMemoryEntry[]>([])
  const proposals = createMemo(() => conversationProposals(read(), props.channelId))
  const [busy, markBusy] = createSignal(false)
  // One effect flips all row actions when busy changes, instead of one busy subscriber per button.
  const rowActions = new Set<HTMLButtonElement>()
  const trackRowAction = (
    button: HTMLButtonElement,
    previous: HTMLButtonElement | undefined
  ): HTMLButtonElement => {
    if (previous) rowActions.delete(previous)
    rowActions.add(button)
    const disabled = untrack(busy)
    if (button.disabled !== disabled) button.disabled = disabled
    return button
  }
  createEffect(
    () => busy(),
    (disabled) => {
      for (const button of rowActions) {
        if (button.disabled !== disabled) button.disabled = disabled
      }
    }
  )
  let card: HTMLElement | undefined
  // A decided proposal leaves with its buttons: the next one has focus after, or the message field.
  const setBusy = keepFocusWhile(markBusy, () =>
    card?.isConnected
      ? card.querySelector<HTMLElement>('button:not(:disabled)')
      : document.querySelector<HTMLElement>('textarea[id^="composer-"]')
  )
  const [failed, setFailed] = createSignal(false)
  createNoticeToast(() => failed() && 'Memory could not be updated. Try again.', {
    key: 'agent-memory-card-error',
  })
  let alive = true
  onCleanup(() => (alive = false))
  // An answer asked for before the one shown is dropped: it would bring a decided proposal back.
  let asked = 0
  let shown = 0
  const ask = async (work: () => Promise<AgentMemoryView>) => {
    const mine = ++asked
    const view = await work()
    if (!alive || mine < shown) return
    shown = mine
    setRead((previous) => reconcileMemoryEntries(previous, view.proposals))
  }
  // A memo: an effect alone runs again on each poll of the turn, even when its key is unchanged.
  let readAgentId = props.agentId
  const readKey = createMemo(() => {
    readAgentId = props.agentId
    return [props.agentId, props.channelId, props.refreshKey, agentMemoryDecisions()].join('\u0000')
  })
  createEffect(readKey, () => {
    // A read that fails leaves the card as it was: memory never gets in the chat's way.
    const service = props.service
    const agentId = readAgentId
    void ask(() => service.list(agentId)).catch(() => undefined)
  })
  const decide = async (entry: ApiAgentMemoryEntry, decision: 'accept' | 'reject') => {
    if (busy() || entry.revision === undefined) return
    setBusy(true)
    setFailed(false)
    try {
      const expectedRevision = entry.revision
      await ask(() => props.service.review(props.agentId, entry.id, { decision, expectedRevision }))
    } catch {
      if (!alive) return
      setFailed(true)
      // It may have been decided elsewhere, which refuses it however often it is pressed here.
      await ask(() => props.service.list(props.agentId)).catch(() => undefined)
    } finally {
      if (alive) setBusy(false)
    }
  }
  return (
    <Show when={proposals().length > 0}>
      <section
        ref={(element) => (card = element)}
        aria-label={`${props.agentName} wants to remember`}
        class="flex min-w-0 flex-col gap-2 rounded-lg border p-3"
      >
        <header class="flex min-w-0 items-center gap-2 text-sm font-medium">
          <Sparkles aria-hidden="true" size={16} class="text-muted-foreground shrink-0" />
          <span class="truncate">{`${props.agentName} wants to remember`}</span>
        </header>
        <ItemGroup listLabel={`${props.agentName} wants to remember`}>
          <For each={proposals()} keyed={(entry) => entry.id}>
            {(entry) => {
              let rejectButton: HTMLButtonElement | undefined
              let saveButton: HTMLButtonElement | undefined
              onCleanup(() => {
                if (rejectButton) rowActions.delete(rejectButton)
                if (saveButton) rowActions.delete(saveButton)
              })
              return (
                <ItemGroupEntry
                  stackTrailing
                  trailing={
                    <>
                      <Button
                        ref={(element) => {
                          rejectButton = trackRowAction(element, rejectButton)
                        }}
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={entry().unreadable ? undefined : `Reject: ${entry().text}`}
                        onClick={firstPress(() => void decide(entry(), 'reject'))}
                      >
                        Reject
                      </Button>
                      <Show when={!entry().unreadable}>
                        <Button
                          ref={(element) => {
                            saveButton = trackRowAction(element, saveButton)
                          }}
                          type="button"
                          size="xs"
                          variant="outline"
                          aria-label={`Save: ${entry().text}`}
                          onClick={firstPress(() => void decide(entry(), 'accept'))}
                        >
                          Save
                        </Button>
                      </Show>
                    </>
                  }
                >
                  <Show
                    when={!entry().unreadable}
                    fallback={
                      <p class="text-muted-foreground min-w-0 text-sm">{UNREADABLE_COPY}</p>
                    }
                  >
                    <p class="min-w-0 text-sm break-words whitespace-pre-wrap">{entry().text}</p>
                  </Show>
                </ItemGroupEntry>
              )
            }}
          </For>
        </ItemGroup>
      </section>
    </Show>
  )
}
