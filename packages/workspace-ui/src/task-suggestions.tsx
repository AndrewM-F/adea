import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { TaskSummary } from '@adea-ai/types'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { ChevronDown, Sparkles } from '@lucide/solid'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import { For, Show, createEffect, createMemo, createSignal } from 'solid-js'

import { firstPress } from './first-press'
import {
  acceptSuggestion,
  dismissSuggestion,
  pendingSuggestions,
  type PendingSuggestion,
} from './task-suggestions-model'

/** How often an open list reads the conversation again, so a new suggestion shows up. */
const REFRESH_MS = 30_000
/** The newest page of the agent's conversation a suggestion can be in. */
const MESSAGE_PAGE = 100

/**
 * "Suggested" (adea#446): the tasks Octy proposed, atop the Tasks list, each with Accept and
 * Dismiss. Self-contained: it reads the agent's own conversation and writes through the routes
 * the board already uses, so it mounts in any Tasks list (the sidebar's, adea!1884) above its
 * groups. It shows nothing while there is nothing to suggest.
 */
export function TaskSuggestions(props: {
  client: Pick<AgentHqApiClient, 'listMessages' | 'createTask' | 'queueTask' | 'deleteMessage'>
  workspaceId: string
  /** The agent whose suggestions these are, and whose own conversation holds them. */
  agent: Readonly<{ id: string; name: string }>
  channelId: string
  /** Called with the Task an Accept made, e.g. to open it or refresh the list below. */
  onAccepted?: (task: TaskSummary) => void
}) {
  const [items, setItems] = createSignal<readonly PendingSuggestion[]>([])
  const [open, setOpen] = createSignal(true)
  const [busy, setBusy] = createSignal<string>()

  // Decided here: a read sent before the decision still lists them.
  const decided = new Set<string>()
  const conversation = createMemo(() => `${props.workspaceId}\u0000${props.channelId}`)
  const refresh = async () => {
    const asked = conversation()
    try {
      const page = await props.client.listMessages(props.workspaceId, props.channelId, {
        tail: true,
        limit: MESSAGE_PAGE,
      })
      if (asked !== conversation()) return
      setItems(pendingSuggestions(page.messages).filter((item) => !decided.has(item.messageId)))
    } catch {
      // Unreadable now: keep what is shown until the next read.
    }
  }

  // Another workspace's agent has its own suggestions: the ones shown go before they are read.
  createEffect(conversation, () => {
    setItems([])
    void refresh()
    // Nobody looking (hidden, or idle for a while) reads nothing; coming back reads at once.
    return visibleInterval(refresh, REFRESH_MS)
  })

  const drop = (messageId: string) => {
    decided.add(messageId)
    setItems((current) => current.filter((item) => item.messageId !== messageId))
  }

  const accept = async (item: PendingSuggestion) => {
    if (busy()) return
    setBusy(item.messageId)
    try {
      const task = await acceptSuggestion(props.client, props.workspaceId, props.agent.id, item)
      drop(item.messageId)
      notify('success', 'Task added', {
        key: `suggestion:${item.messageId}`,
        description: `${props.agent.name} will start it.`,
      })
      props.onAccepted?.(task)
    } catch {
      notify('error', 'Couldn’t add the task. Try again.', { key: `suggestion:${item.messageId}` })
    } finally {
      setBusy(undefined)
    }
  }

  const dismiss = async (item: PendingSuggestion) => {
    if (busy()) return
    setBusy(item.messageId)
    try {
      await dismissSuggestion(props.client, props.workspaceId, item)
      drop(item.messageId)
      notify('info', 'Suggestion dismissed', { key: `suggestion:${item.messageId}` })
    } catch {
      notify('error', 'Couldn’t dismiss it. Try again.', { key: `suggestion:${item.messageId}` })
      await refresh()
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Show when={items().length > 0}>
      <section aria-label="Suggested" class="flex min-w-0 flex-col gap-1">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          class="min-w-0 justify-start self-start"
          aria-expanded={open() ? 'true' : 'false'}
          data-suggestions-toggle=""
          onClick={() => setOpen(!open())}
        >
          <span class="truncate">Suggested · {items().length}</span>
          <ChevronDown aria-hidden="true" class={open() ? 'shrink-0' : 'shrink-0 -rotate-90'} />
        </Button>
        <Show when={open()}>
          <ul class="flex min-w-0 flex-col">
            <For each={items()} keyed={(item) => item.messageId}>
              {(item) => (
                <li class="flex min-w-0 items-start gap-2 rounded-md px-2 py-1.5">
                  <Sparkles
                    aria-hidden="true"
                    size={16}
                    class="text-muted-foreground mt-0.5 shrink-0"
                  />
                  <span class="flex min-w-0 flex-1 flex-col gap-1">
                    <span class="truncate text-sm font-medium">{item().suggestion.title}</span>
                    <Show when={item().suggestion.why}>
                      <span class="text-muted-foreground truncate text-xs">
                        {item().suggestion.why}
                      </span>
                    </Show>
                    <span class="flex gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={busy() !== undefined}
                        aria-busy={busy() === item().messageId ? 'true' : 'false'}
                        aria-label={`Accept ${item().suggestion.title}`}
                        data-suggestion-action=""
                        onClick={firstPress(() => void accept(item()))}
                      >
                        <Show when={busy() === item().messageId}>
                          <Spinner size="inline" label={false} />
                        </Show>
                        Accept
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busy() !== undefined}
                        aria-label={`Dismiss ${item().suggestion.title}`}
                        data-suggestion-action=""
                        onClick={firstPress(() => void dismiss(item()))}
                      >
                        Dismiss
                      </Button>
                    </span>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </Show>
  )
}
