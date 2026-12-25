// One conversation from before Roam, read from this machine's own copy: no account, no network, no
// composer. It is always named as an earlier one, so an old message is never taken for a new one.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ArtifactSummary } from '@adea-ai/types'
import { createMediaQuery } from '@adea-ai/app-framework/app-utilities'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { MessageScroller } from '@adea-ai/app-ui/components/message-scroller'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import {
  ConversationPane,
  MessageDayDivider,
  ThreadPanel,
} from '@adea-ai/ui/components/conversation'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { ArrowLeft, History } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'

import { keyedRows } from '../keyed-rows'
import { MessageRow } from '../message-row'
import { deviceDateFormat } from '../device-date-format'
import { createTranscriptDays } from '../transcript-history'
import { WorkspaceEmpty } from '../workspace-states'
import type { RoamListItem } from './areas'
import {
  createEarlierConversations,
  type EarlierConversations,
  type EarlierConversationSummary,
  type EarlierMessage,
} from './earlier-archive'

const dayText = deviceDateFormat('full-day', { dateStyle: 'full' })
const NO_AGENTS: ReadonlyMap<string, AgentSummary> = new Map()
const NO_ARTIFACTS: ReadonlyMap<string, ArtifactSummary> = new Map()

const failedToLoad = () =>
  notifyError('More messages could not be loaded', { description: 'Try again.' })

type Loaded = Readonly<{
  conversation: EarlierConversationSummary
  messages: readonly EarlierMessage[]
  older: boolean
  newer: boolean
}>

/** The page of a row in `earlier-list.tsx`. On a wide window the list stays beside it. */
export function EarlierConversationPage(props: {
  client: Pick<AgentHqApiClient, 'readLegacyArchive'>
  workspaceId: string
  item: RoamListItem
  onBack: () => void
}) {
  const narrow = createMediaQuery('(max-width: 48rem)')
  const archive = createMemo(() => createEarlierConversations(props.client, props.workspaceId))
  return (
    <EarlierConversation
      archive={archive()}
      conversationId={props.item.id}
      messageId={props.item.message}
      onBack={narrow() ? props.onBack : undefined}
    />
  )
}

/** One earlier conversation, as it was. `messageId` is where an old link pointed. */
export function EarlierConversation(props: {
  archive: EarlierConversations
  conversationId: string
  messageId?: string
  /** Phone width: back to the list. */
  onBack?: () => void
}) {
  const [loaded, setLoaded] = createSignal<Loaded>()
  const [failed, setFailed] = createSignal<'missing' | 'unavailable'>()
  const [attempt, setAttempt] = createSignal(0)
  const [thread, setThread] = createSignal<EarlierMessage>()
  /** The control the thread was opened from, which gets the keyboard back. */
  let opener: HTMLElement | null = null
  const [replies, setReplies] = createSignal<readonly EarlierMessage[]>()
  const [moreReplies, setMoreReplies] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [transcript, setTranscript] = createSignal<HTMLElement>()

  createEffect(
    () => [props.archive, props.conversationId, props.messageId, attempt()] as const,
    ([archive, id, messageId]) => {
      let current = true
      setLoaded(undefined)
      setFailed(undefined)
      setThread(undefined)
      const open = async () => {
        const [conversation, target] = await Promise.all([
          archive.conversation(id),
          messageId ? archive.message(messageId).catch(() => undefined) : undefined,
        ])
        // An old link can point at a message of another conversation; this one still opens.
        const wanted = target?.channelId === id ? target : undefined
        const root = wanted?.threadRootMessageId
          ? await archive.message(wanted.threadRootMessageId).catch(() => undefined)
          : wanted
        const [page, after] = await Promise.all([
          archive.messages(id, root ? { before: root.sequence + 1 } : {}),
          root ? archive.messages(id, { after: root.sequence }) : undefined,
        ])
        if (!current) return
        setLoaded({
          conversation,
          messages: [...page.messages, ...(after?.messages ?? [])],
          older: page.more,
          newer: after?.more === true,
        })
        if (root && wanted?.threadRootMessageId) setThread(root)
      }
      open().catch((error: unknown) => {
        if (current)
          setFailed((error as { status?: number }).status === 404 ? 'missing' : 'unavailable')
      })
      return () => {
        current = false
      }
    }
  )

  // An old link lands on the message it named.
  createEffect(
    () => [loaded()?.conversation.id, transcript(), props.messageId] as const,
    ([id, element, messageId]) => {
      if (!id || !element || !messageId) return
      requestAnimationFrame(() =>
        element
          .querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
          ?.scrollIntoView({ block: 'center' })
      )
    }
  )

  // Not the signal: the scroller can ask twice before it has settled.
  let running = false
  const load = async (side: 'older' | 'newer') => {
    const from = loaded()
    const edge = side === 'older' ? from?.messages[0] : from?.messages.at(-1)
    if (!from || !edge || running) return
    running = true
    setLoading(true)
    try {
      const page = await props.archive.messages(
        from.conversation.id,
        side === 'older' ? { before: edge.sequence } : { after: edge.sequence }
      )
      setLoaded((now) =>
        now?.conversation.id !== from.conversation.id
          ? now
          : side === 'older'
            ? { ...now, messages: [...page.messages, ...now.messages], older: page.more }
            : { ...now, messages: [...now.messages, ...page.messages], newer: page.more }
      )
    } catch {
      failedToLoad()
    } finally {
      running = false
      setLoading(false)
    }
  }

  const readReplies = async (root: EarlierMessage, after?: number) => {
    const page = await props.archive.messages(root.channelId, {
      thread: root.id,
      after: after ?? root.sequence,
    })
    if (thread()?.id !== root.id) return
    setReplies((now) =>
      after === undefined
        ? page.messages
        : // A second press asked for the same page: it is there already.
          now?.at(-1)?.sequence === after
          ? [...now, ...page.messages]
          : now
    )
    setMoreReplies(page.more)
  }
  createEffect(thread, (root) => {
    setReplies(undefined)
    setMoreReplies(false)
    if (!root) return
    readReplies(root).catch(() => {
      if (thread()?.id !== root.id) return
      failedToLoad()
      setThread(undefined)
    })
  })

  const days = createMemo(() => createTranscriptDays(dayText()))
  const rows = keyedRows(
    createMemo(() => days()(loaded()?.messages ?? [])),
    ({ message }) => message.id
  )

  return (
    <Show
      when={!failed()}
      fallback={
        <WorkspaceEmpty
          title={
            failed() === 'missing'
              ? 'This conversation is not on this machine'
              : 'This conversation could not be read'
          }
          detail={
            failed() === 'missing'
              ? 'Open it on the machine where it took place.'
              : 'It is still saved on this machine.'
          }
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() =>
                failed() === 'missing' && props.onBack
                  ? props.onBack()
                  : setAttempt((count) => count + 1)
              }
            >
              {failed() === 'missing' && props.onBack ? 'Back' : 'Try again'}
            </Button>
          }
        />
      }
    >
      <ConversationPane
        aria-label="Earlier conversation"
        gutter
        header={
          <header class="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2">
            <Show when={props.onBack}>
              <ActionButton
                type="button"
                variant="ghost"
                size="icon-sm"
                tooltip="Back to conversations"
                aria-label="Back to conversations"
                onClick={() => props.onBack?.()}
              >
                <ArrowLeft aria-hidden="true" />
              </ActionButton>
            </Show>
            <h2
              class="min-w-0 flex-1 basis-40 truncate text-sm font-medium"
              title={loaded()?.conversation.title}
            >
              {loaded()?.conversation.title}
            </h2>
            <Badge variant="outline" class="shrink-0">
              <History aria-hidden="true" />
              Earlier · read only
            </Badge>
          </header>
        }
        thread={
          <Show when={thread()} keyed>
            {(root) => (
              <ThreadPanel
                class="w-full"
                label={nameOf(root)}
                count={root.replies}
                root={<EarlierMessageRow message={root} />}
                onClose={() => {
                  setThread(undefined)
                  opener?.focus()
                }}
              >
                <Show
                  when={replies()}
                  fallback={<LoadingSkeleton label="Loading replies" shape="lines" />}
                >
                  <For each={replies()}>{(reply) => <EarlierMessageRow message={reply} />}</For>
                </Show>
                <Show when={moreReplies()}>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      void readReplies(root, replies()?.at(-1)?.sequence).catch(failedToLoad)
                    }
                  >
                    Load more replies
                  </Button>
                </Show>
              </ThreadPanel>
            )}
          </Show>
        }
      >
        <MessageScroller
          gutter
          role="log"
          aria-label="Earlier messages"
          ref={setTranscript}
          resetKey={props.conversationId}
          hasOlder={loaded()?.older === true}
          loadingOlder={loading()}
          onLoadOlder={() => load('older')}
        >
          <Show
            when={loaded()}
            fallback={<LoadingSkeleton label="Loading messages" shape="lines" count={6} />}
          >
            <Show when={loaded()?.messages.length === 0}>
              <WorkspaceEmpty
                title="No messages"
                detail="Nothing was written in this conversation."
              />
            </Show>
            <For each={rows()}>
              {(row) => (
                <>
                  <Show when={row.item().showDayDivider}>
                    <MessageDayDivider label={row.item().dayLabel} role="separator" />
                  </Show>
                  <EarlierMessageRow
                    message={row.item().message}
                    highlighted={row.key === props.messageId}
                    onOpenReplies={(root) => {
                      opener = document.activeElement as HTMLElement | null
                      setThread(root)
                    }}
                  />
                </>
              )}
            </For>
            <Show when={loaded()?.newer}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={loading()}
                onClick={() => void load('newer')}
              >
                Load newer messages
              </Button>
            </Show>
          </Show>
        </MessageScroller>
      </ConversationPane>
    </Show>
  )
}

const nameOf = (message: EarlierMessage) =>
  message.sender.kind === 'user' ? 'You' : (message.senderName ?? 'ADEA')

/** The app's own message row with nothing to do on it: no edit, delete, retry or reply. */
function EarlierMessageRow(props: {
  message: EarlierMessage
  highlighted?: boolean
  onOpenReplies?: (root: EarlierMessage) => void
}) {
  // The name the agent had, which outlives the agent.
  const agents = createMemo<ReadonlyMap<string, AgentSummary>>(() => {
    const { sender, senderName } = props.message
    if (sender.kind !== 'agent' || !sender.agentId || !senderName) return NO_AGENTS
    const named = { id: sender.agentId, name: senderName, presentationMetadata: {} }
    return new Map([[sender.agentId, named as AgentSummary]])
  })
  return (
    <MessageRow
      agents={agents()}
      artifacts={NO_ARTIFACTS}
      message={props.message}
      highlighted={props.highlighted}
      turns={
        <Show when={props.onOpenReplies && props.message.replies > 0}>
          <Button
            type="button"
            variant="link"
            size="xs"
            class="self-start"
            onClick={() => props.onOpenReplies?.(props.message)}
          >
            {props.message.replies === 1 ? '1 reply' : `${props.message.replies} replies`}
          </Button>
        </Show>
      }
    />
  )
}
