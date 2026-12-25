import type { AgentSummary, ArtifactSummary, OpenedMessage, TaskSummary } from '@adea-ai/types'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  settledData,
  useArtifactBackfill,
  useArtifactOlderPages,
  useCreateMessageMutation,
  useMessageListQuery,
} from '@adea-ai/data'
import { ThreadPanel as SharedThreadPanel } from '@adea-ai/ui/components/conversation'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { MailOpen } from '@lucide/solid'
import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'

import { sameShownMessage } from './transcript-history'
import { keyedRows } from './keyed-rows'
import { MessageComposer, type ComposerSubmission } from './message-composer'
import { MessageRow } from './message-row'
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { PrivateContentResolver } from './platform'
import { WorkspaceError, WorkspaceSkeleton } from './workspace-states'
import { useViewActive } from './view-active'

export function ThreadPanel(props: {
  agents: readonly AgentSummary[]
  artifacts: readonly ArtifactSummary[]
  channelId: string
  client: AgentHqApiClient
  draft: string
  onClose: () => void
  onDraftChange: (value: string) => void
  /** A reply was taken after this thread closed. */
  onDraftSent?: (bodyText: string) => void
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
    { limit: 100, threadRootMessageId: props.root.id }
  )
  let lastMarkedRead = 0
  const [panel, setPanel] = createSignal<HTMLElement>()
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
    const messages = settledData(replies)?.messages ?? []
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
  createEffect(() => [active(), settledData(replies)?.messages] as const, markVisible)
  onSettled(() => {
    window.addEventListener('focus', markVisible)
    document.addEventListener('visibilitychange', markVisible)
    return () => {
      window.removeEventListener('focus', markVisible)
      document.removeEventListener('visibilitychange', markVisible)
    }
  })

  createEffect(
    () => {
      const target = props.searchTargetMessageId
      if (!target) return
      void settledData(replies)?.messages
      return target
    },
    (target) => {
      if (!target) return
      requestAnimationFrame(() =>
        panel()
          ?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(target)}"]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      )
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
      ...(settledData(replies)?.messages ?? []).flatMap(({ artifactIds }) => artifactIds),
    ]
  )
  const taskById = createMemo(() => new Map(props.tasks.map((task) => [task.id, task])))
  const agentById = createMemo(() => new Map(props.agents.map((agent) => [agent.id, agent])))
  const replyList = createMemo(() => {
    const fetched = settledData(replies)?.messages ?? []
    const fetchedIds = new Set(fetched.map(({ id }) => id))
    return [...fetched, ...committedReplies().filter(({ id }) => !fetchedIds.has(id))].toSorted(
      (left, right) => left.sequence - right.sequence
    )
  })
  // Keyed by message id: a refetched page updates rows in place instead of
  // remounting the reply list on every new object identity.
  const replyRows = keyedRows(replyList, (message) => message.id, sameShownMessage)

  const submit = async (submission: ComposerSubmission) => {
    const created = await createMessage.mutateAsync({
      ...submission,
      replyToMessageId: props.root.id,
      threadRootMessageId: props.root.id,
    })
    // Merge the committed reply immediately: the invalidation refetch lands
    // later and dedupes it by id, but the reply should not wait a round trip.
    setCommittedReplies((current) =>
      current.some(({ id }) => id === created.message.id) ? current : [...current, created.message]
    )
  }

  const headerActions = (
    <ActionButton
      type="button"
      variant="ghost"
      size="icon-sm"
      tooltip="Mark thread unread"
      aria-label="Mark thread unread"
      onClick={() => void props.onMarkUnread()}
    >
      <MailOpen aria-hidden="true" />
    </ActionButton>
  )
  const composer = (
    <MessageComposer
      agents={props.agents}
      artifacts={props.artifacts}
      artifactPager={artifactPager}
      channelId={`thread-${props.root.id}`}
      draft={props.draft}
      onDraftChange={props.onDraftChange}
      onSentElsewhere={(_channelId, bodyText) => props.onDraftSent?.(bodyText)}
      onSubmit={submit}
      replyTo={{
        label: props.root.bodyText?.slice(0, 56) || 'private message',
        onDismiss: () => props.onClose(),
      }}
      voice={props.voice}
    />
  )

  return (
    <SharedThreadPanel
      ref={setPanel}
      data-conventional-thread=""
      count={replyList().length}
      headerActions={headerActions}
      label="Focused discussion"
      onClose={() => props.onClose()}
      root={
        // A long root message scrolls in its own box, so the replies and the composer keep theirs.
        <div class="max-h-64 overflow-y-auto">
          <MessageRow
            agents={agentById()}
            artifacts={artifactById()}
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
      <Show when={replies.isError}>
        <WorkspaceError error={replies.error} retry={() => void replies.refetch()} />
      </Show>
      <For each={replyRows()}>
        {(entry) => (
          <MessageRow
            agents={agentById()}
            artifacts={artifactById()}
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
