// What an Agent proposed to remember in this conversation, as a card in its main chat (adea#440,
// canvas ChM6Orchestrator): each fact with Reject and Save, at the revision shown. Saving keeps it
// for the Agent's later chats with this person; nothing is kept before. Edit and the full list stay
// in Customize › Memory.
import type { ApiAgentMemoryEntry } from '@adea-ai/api-client'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ItemGroup, ItemGroupEntry } from '@adea-ai/ui/components/ui/item'
import { Sparkles } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'

import { UNREADABLE_COPY, type AgentMemoryService } from './agent-memory-section'

/** The proposals this conversation's turns made; others are reviewed in Customize. */
export function conversationProposals(
  proposals: readonly ApiAgentMemoryEntry[],
  channelId: string
): ApiAgentMemoryEntry[] {
  return proposals.filter(
    (entry) => entry.status === 'pending' && entry.source?.channelId === channelId
  )
}

export function AgentMemoryReviewCard(props: {
  service: AgentMemoryService
  agentId: string
  agentName: string
  channelId: string
  /** Changes when a turn in this conversation settles, so new proposals are read. */
  refreshKey: string
}) {
  const [proposals, setProposals] = createSignal<readonly ApiAgentMemoryEntry[]>([])
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  createNoticeToast(() => failed() && 'Memory could not be updated. Try again.', {
    key: 'agent-memory-card-error',
  })
  let alive = true
  onCleanup(() => (alive = false))
  const show = (view: Readonly<{ proposals: readonly ApiAgentMemoryEntry[] }>) => {
    if (alive) setProposals(conversationProposals(view.proposals, props.channelId))
  }
  // A memo: an effect alone runs again on each poll of the turn, even when its key is unchanged.
  const readKey = createMemo(() =>
    [props.agentId, props.channelId, props.refreshKey].join('\u0000')
  )
  createEffect(readKey, (key) => {
    // A read that fails leaves the card as it was: memory never gets in the chat's way.
    void props.service
      .list(key.split('\u0000')[0]!)
      .then(show)
      .catch(() => undefined)
  })
  const decide = async (entry: ApiAgentMemoryEntry, decision: 'accept' | 'reject') => {
    if (busy() || entry.revision === undefined) return
    setBusy(true)
    setFailed(false)
    try {
      show(
        await props.service.review(props.agentId, entry.id, {
          decision,
          expectedRevision: entry.revision,
        })
      )
    } catch {
      if (alive) setFailed(true)
    } finally {
      if (alive) setBusy(false)
    }
  }
  return (
    <Show when={proposals().length > 0}>
      <section
        aria-label={`${props.agentName} wants to remember`}
        class="flex min-w-0 flex-col gap-2 rounded-lg border p-3"
      >
        <header class="flex min-w-0 items-center gap-2 text-sm font-medium">
          <Sparkles aria-hidden="true" size={16} class="text-muted-foreground shrink-0" />
          <span class="truncate">{`${props.agentName} wants to remember`}</span>
        </header>
        <ItemGroup listLabel={`${props.agentName} wants to remember`}>
          <For each={proposals()}>
            {(entry) => (
              <ItemGroupEntry
                stackTrailing
                trailing={
                  <>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy()}
                      onClick={() => void decide(entry, 'reject')}
                    >
                      Reject
                    </Button>
                    <Show when={!entry.unreadable}>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy()}
                        onClick={() => void decide(entry, 'accept')}
                      >
                        Save
                      </Button>
                    </Show>
                  </>
                }
              >
                <Show
                  when={!entry.unreadable}
                  fallback={<p class="text-muted-foreground min-w-0 text-sm">{UNREADABLE_COPY}</p>}
                >
                  <p class="min-w-0 text-sm break-words whitespace-pre-wrap">{entry.text}</p>
                </Show>
              </ItemGroupEntry>
            )}
          </For>
        </ItemGroup>
      </section>
    </Show>
  )
}
