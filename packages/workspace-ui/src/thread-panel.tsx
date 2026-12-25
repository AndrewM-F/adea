import type { AgentSummary, ArtifactSummary, OpenedMessage, TaskSummary } from '@adea-ai/types'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  settledConversationPage,
  useArtifactBackfill,
  useArtifactOlderPages,
  useCreateMessageMutation,
  useFetchMessagePage,
  useMessageListQuery,
} from '@adea-ai/data'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { ThreadPanel as SharedThreadPanel } from '@adea-ai/ui/components/conversation'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { MailOpen } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  flush,
  For,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'

import {
  bodiesOpened,
  isUnopened,
  sameShownMessage,
  SEARCH_HIT_PAGES,
  withOlderPage,
  withTailPage,
  type TranscriptHistory,
} from './transcript-history'
import { keepFocus } from './keep-focus'
import { keyedRows } from './keyed-rows'
import {
  composerFailureMessage,
  messageAlreadyArrived,
  MessageComposer,
  WorkspaceSwitchedError,
  type ComposerSubmission,
} from './message-composer'
import { MessageRow, scrollToSearchHit } from './message-row'
import { characterStart } from './new-conversation-model'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { PrivateContentResolver } from './platform'
import { WorkspaceError, WorkspaceSkeleton } from './workspace-states'
import { useViewActive } from './view-active'

/** The newest page of replies, as the surface's prefetch reads it. */
const THREAD_PAGE_REPLIES = 100
const NO_REPLIES: TranscriptHistory = { messages: [] }

export function ThreadPanel(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  channelId: string
  /** Names the conversation of a reply that fails after its thread was closed. */
  conversationName?: string
  client: AgentHqApiClient
  currentUserId?: string
  draft: string
  onClose: () => void
  onDraftChange: (value: string) => void
  /** Called when a reply is confirmed sent after this thread was closed. */
  onSentAway?: (bodyText: string) => void
  onOpenTask: (taskId: string) => void
  onMarkRead: (lastReadSequence: number) => Promise<void>
  onMarkUnread: () => Promise<void>
  privateContent?: PrivateContentResolver
  root: OpenedMessage
  searchTargetMessageId: string | null
  tasks: readonly TaskSummary[]
  voice?: VoiceClient
  workspaceId: string
}) {
  const active = useViewActive()
  const replies = useMessageListQuery(
    props.client,
    () => props.workspaceId,
    () => props.channelId,
    { limit: THREAD_PAGE_REPLIES, tail: true, threadRootMessageId: props.root.id }
  )
  const fetchPage = useFetchMessagePage(
    props.client,
    () => props.workspaceId,
    () => props.channelId
  )
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[props.workspaceId] ?? 0
  )
  // The loaded replies and the audience they were read under; another audience's are never shown.
  const [loaded, setLoaded] = createSignal({ epoch: untrack(audienceEpoch), history: NO_REPLIES })
  const history = () => (loaded().epoch === audienceEpoch() ? loaded().history : NO_REPLIES)
  const [loadingEarlier, setLoadingEarlier] = createSignal(false)
  // Drawn only while earlier replies are left out; its parent is what scrolls.
  const [earlierRow, setEarlierRow] = createSignal<HTMLElement>()
  let opened = false
  createEffect(
    () => {
      const epoch = audienceEpoch()
      return { epoch, page: settledConversationPage(replies, epoch) }
    },
    ({ epoch, page }) => {
      if (!page) return
      const shown = untrack(loaded)
      setLoaded((current) => ({
        epoch,
        history: withTailPage(current.epoch === epoch ? current.history : NO_REPLIES, page),
      }))
      if (shown.epoch === epoch && bodiesOpened(shown.history.messages, page.messages))
        void openEarlier(epoch, page.messages[0]!.sequence)
      if (opened) return
      opened = true
      // A thread cut to its newest replies starts at the newest one, not at the cut.
      // Rows get their real height as they are first drawn, so it takes a few frames to settle.
      let frames = 6
      let placed = 0
      const toNewest = () => {
        const replyList = earlierRow()?.parentElement
        const target = untrack(() => props.searchTargetMessageId)
        if (!replyList || (target && target !== props.root.id)) return
        // Above where it was put: the reader has started to scroll.
        if (replyList.scrollTop < placed) return
        replyList.scrollTop = replyList.scrollHeight
        placed = replyList.scrollTop
        frames -= 1
        if (frames) requestAnimationFrame(toNewest)
      }
      requestAnimationFrame(toNewest)
    }
  )
  // The key that opens sealed replies can arrive after earlier pages were read. Only the newest page
  // is read again then, so the earlier replies still sealed are read here, back from `before`.
  const openEarlier = async (epoch: number, before: number): Promise<void> => {
    const rootId = untrack(() => props.root.id)
    try {
      let sealed = untrack(loaded).history.messages.filter(
        (message) => isUnopened(message) && message.sequence < before
      )
      while (sealed.length) {
        const page = await fetchPage({
          beforeSequence: sealed.at(-1)!.sequence + 1,
          limit: THREAD_PAGE_REPLIES,
          threadRootMessageId: rootId,
        })
        if (closed || page.conversationAudienceEpoch !== epoch) return
        const bodies = new Map(
          page.messages.filter((message) => !isUnopened(message)).map((entry) => [entry.id, entry])
        )
        setLoaded((current) =>
          current.epoch === epoch
            ? {
                epoch,
                history: {
                  ...current.history,
                  messages: current.history.messages.map(
                    (message) => (isUnopened(message) && bodies.get(message.id)) || message
                  ),
                },
              }
            : current
        )
        const oldest = page.messages[0]?.sequence ?? 0
        sealed = sealed.slice(0, -1).filter(({ sequence }) => sequence < oldest)
      }
    } catch {
      // They keep saying they could not be opened; opening the thread again reads them.
    }
  }
  const loadEarlier = async () => {
    const before = history().olderBefore
    const epoch = audienceEpoch()
    if (before === undefined || loadingEarlier()) return
    setLoadingEarlier(true)
    try {
      const page = await fetchPage({
        beforeSequence: before,
        limit: THREAD_PAGE_REPLIES,
        threadRootMessageId: props.root.id,
      })
      if (page.conversationAudienceEpoch !== epoch) return
      const replyList = earlierRow()?.parentElement
      const belowTop = replyList ? replyList.scrollHeight - replyList.scrollTop : 0
      setLoaded((current) =>
        current.epoch === epoch && current.history.olderBefore === before
          ? { epoch, history: withOlderPage(current.history, page) }
          : current
      )
      // The replies land above what the reader sees, which stays where it is.
      flush()
      if (replyList) replyList.scrollTop = replyList.scrollHeight - belowTop
    } catch {
      notifyError('Earlier replies could not be loaded. Try again.', {
        key: 'thread-earlier-replies',
      })
    } finally {
      setLoadingEarlier(false)
    }
  }
  let lastMarkedRead = 0
  const [panel, setPanel] = createSignal<HTMLElement>()
  // Load earlier replies is off while it reads and goes with the last page: the first reply then gets
  // its focus, where the earlier ones start.
  createEffect(panel, (element) =>
    element
      ? keepFocus(
          element,
          () =>
            element.querySelector<HTMLElement>(
              '[aria-label="Thread replies"] [data-message-id] button'
            ) ?? element.querySelector('textarea')
        )
      : undefined
  )
  // Replies committed locally while the mutation's invalidation refetches the
  // thread page — deduplicated by id once the authoritative list catches up.
  const [committedReplies, setCommittedReplies] = createSignal<readonly OpenedMessage[]>([])

  createEffect(
    () => props.root.id,
    () => {
      lastMarkedRead = 0
      setCommittedReplies([])
    }
  )

  const markVisible = () => {
    if (!active()) return
    const { messages } = history()
    if (!messages.length) return
    const lastReadSequence = Math.max(...messages.map(({ sequence }) => sequence))
    if (
      document.visibilityState !== 'visible' ||
      !document.hasFocus() ||
      lastMarkedRead >= lastReadSequence
    )
      return
    lastMarkedRead = lastReadSequence
    void props.onMarkRead(lastReadSequence).catch(() => {
      if (lastMarkedRead === lastReadSequence) lastMarkedRead = 0
    })
  }
  createEffect(() => [active(), history()] as const, markVisible)
  onSettled(() => {
    window.addEventListener('focus', markVisible)
    document.addEventListener('visibilitychange', markVisible)
    return () => {
      window.removeEventListener('focus', markVisible)
      document.removeEventListener('visibilitychange', markVisible)
    }
  })

  // One object per pick, so picking the same result again goes back to it.
  const searchTarget = createMemo(() => {
    const id = props.searchTargetMessageId
    return id ? { id } : undefined
  })
  type SearchTarget = ReturnType<typeof searchTarget>
  // The hit the reader was already taken to: later replies leave them where they are.
  let landedTarget: SearchTarget
  let searchedPages: { target?: SearchTarget; before?: number; count: number } = { count: 0 }
  createEffect(
    () => {
      const target = searchTarget()
      if (!target) return
      const { messages, olderBefore } = history()
      const fresh = !replies.isFetching
      const missing = target.id !== props.root.id && !messages.some(({ id }) => id === target.id)
      return {
        target,
        fresh,
        older: fresh && missing && !loadingEarlier() ? olderBefore : undefined,
      }
    },
    (search) => {
      if (!search) return
      const { target, fresh, older } = search
      if (target === landedTarget) return
      if (target !== searchedPages.target) searchedPages = { target, count: 0 }
      // A cursor that did not move is a page that failed: it is not asked for again.
      if (
        older !== undefined &&
        older !== searchedPages.before &&
        searchedPages.count < SEARCH_HIT_PAGES
      ) {
        searchedPages = { target, before: older, count: searchedPages.count + 1 }
        untrack(() => void loadEarlier())
      }
      requestAnimationFrame(() => {
        const row = panel()?.querySelector<HTMLElement>(
          `[data-message-id="${CSS.escape(target.id)}"]`
        )
        if (!row) return
        scrollToSearchHit(row)
        if (fresh) landedTarget = target
      })
    }
  )

  const createMessage = useCreateMessageMutation(
    props.client,
    () => props.workspaceId,
    () => props.channelId
  )
  const artifactPager = useArtifactOlderPages(props.client, () => props.workspaceId)
  const artifactById = createMemo(
    () => new Map(props.artifacts.map((artifact) => [artifact.id, artifact]))
  )
  // The thread's own rows resolve their attachments against the page-loaded artifact list, so the
  // ids this thread names and the page does not hold are read by id and merged into it.
  useArtifactBackfill(
    props.client,
    () => props.workspaceId,
    () => [
      ...props.root.artifactIds,
      ...history().messages.flatMap(({ artifactIds }) => artifactIds),
    ]
  )
  const taskById = createMemo(() => new Map(props.tasks.map((task) => [task.id, task])))
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  const replyList = createMemo(() => {
    const fetched = history().messages
    const fetchedIds = new Set(fetched.map(({ id }) => id))
    return [...fetched, ...committedReplies().filter(({ id }) => !fetchedIds.has(id))].toSorted(
      (left, right) => left.sequence - right.sequence
    )
  })
  // Keyed by message id: a refetched page updates rows in place instead of
  // remounting the reply list on every new object identity.
  const replyRows = keyedRows(replyList, (message) => message.id, sameShownMessage)

  let closed = false
  onCleanup(() => {
    closed = true
  })
  /**
   * A sent reply lands below the replies on screen, and nothing else in the panel would show it.
   * Rows get their real height as they are first drawn, so it takes a few frames to settle.
   */
  const bringIntoView = (id: string, frames = 6, placed = 0) => {
    requestAnimationFrame(() => {
      const row = panel()?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      const list = row?.closest('[aria-label="Thread replies"]')
      // Above where it was put: the reader has started to scroll.
      if (list && list.scrollTop < placed) return
      row?.scrollIntoView({ block: 'nearest' })
      if (frames > 1) bringIntoView(id, frames - 1, list?.scrollTop)
    })
  }
  const submit = async (submission: ComposerSubmission) => {
    const rootId = props.root.id
    const name = props.conversationName
    const home = workspaceStore.getState().selectedWorkspaceId
    const created = await createMessage
      .mutateAsync({ ...submission, replyToMessageId: rootId, threadRootMessageId: rootId })
      .catch((error: unknown) => {
        if (messageAlreadyArrived(error)) return undefined
        // The composer says why while the thread is open; once it is closed nothing would.
        if (closed) {
          // Switching workspace cleared every draft.
          const switched = workspaceStore.getState().selectedWorkspaceId !== home
          notifyError(composerFailureMessage(switched ? new WorkspaceSwitchedError() : error), {
            key: `composer-not-sent:thread-${rootId}`,
            ...(name ? { description: name } : {}),
          })
        }
        throw error
      })
    if (!created) {
      if (!closed) void replies.refetch()
      return
    }
    // Merge the committed reply immediately: the invalidation refetch lands
    // later and dedupes it by id, but the reply should not wait a round trip.
    setCommittedReplies((current) =>
      current.some(({ id }) => id === created.message.id) ? current : [...current, created.message]
    )
    bringIntoView(created.message.id)
  }

  // This machine keeps no mark for a thread (only the person replies in one there).
  const headerActions = (
    <Show when={!props.client.hasLocalAgent?.(props.workspaceId)}>
      <ActionButton
        type="button"
        variant="ghost"
        size="icon-sm"
        tooltip="Mark thread unread"
        aria-label="Mark thread unread"
        onClick={() =>
          void props
            .onMarkUnread()
            .catch(() =>
              notifyError('The thread could not be marked unread.', { key: 'thread-mark' })
            )
        }
      >
        <MailOpen aria-hidden="true" />
      </ActionButton>
    </Show>
  )
  const composer = (
    <MessageComposer
      agents={props.agents}
      artifacts={props.artifacts}
      artifactPager={artifactPager}
      channelId={`thread-${props.root.id}`}
      draft={props.draft}
      onDraftChange={props.onDraftChange}
      onSubmit={submit}
      onSentAway={(_channelId, bodyText) => props.onSentAway?.(bodyText)}
      replyTo={{
        label:
          props.root.bodyText?.slice(0, characterStart(props.root.bodyText, 56)) ||
          'private message',
        onDismiss: () => props.onClose(),
      }}
      voice={props.voice}
    />
  )

  return (
    <SharedThreadPanel
      ref={setPanel}
      data-conventional-thread=""
      // Only a thread read to its first reply knows how many it has.
      count={
        history().olderBefore !== undefined ||
        (!replyList().length && (replies.isPending || replies.isError))
          ? undefined
          : replyList().length
      }
      headerActions={headerActions}
      label="Focused discussion"
      onClose={() => props.onClose()}
      root={
        // A long root message scrolls in its own box, so the replies and the composer keep theirs.
        <div class="max-h-64 overflow-y-auto">
          <MessageRow
            agents={agentById()}
            artifacts={artifactById()}
            currentUserId={props.currentUserId}
            message={props.root}
            highlighted={props.root.id === props.searchTargetMessageId}
            onOpenTask={props.onOpenTask}
            privateContent={props.privateContent}
            task={props.root.taskId ? taskById().get(props.root.taskId) : undefined}
            voice={props.voice}
          />
        </div>
      }
      composer={composer}
    >
      <Show when={replies.isPending}>
        <WorkspaceSkeleton label="Loading thread replies" />
      </Show>
      <Show when={replies.isError && !replyList().length}>
        <WorkspaceError error={replies.error} retry={() => void replies.refetch()} />
      </Show>
      <Show when={history().olderBefore !== undefined}>
        <div ref={setEarlierRow} class="flex justify-center py-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loadingEarlier()}
            onClick={() => void loadEarlier()}
          >
            <Show when={loadingEarlier()}>
              <Spinner size="inline" label={false} />
            </Show>
            Load earlier replies
          </Button>
        </div>
      </Show>
      <For each={replyRows()}>
        {(entry) => (
          <MessageRow
            agents={agentById()}
            artifacts={artifactById()}
            currentUserId={props.currentUserId}
            message={entry.item()}
            highlighted={entry.item().id === props.searchTargetMessageId}
            onOpenTask={props.onOpenTask}
            privateContent={props.privateContent}
            task={entry.item().taskId ? taskById().get(entry.item().taskId!) : undefined}
            voice={props.voice}
          />
        )}
      </For>
    </SharedThreadPanel>
  )
}
