import type { AgentSummary, ArtifactSummary, MessageSummary, TaskSummary } from '@adea-ai/types'
import {
  ConversationAvatar,
  MessageBody as SharedMessageBody,
} from '@adea-ai/ui/components/conversation'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { Bubble } from '@adea-ai/ui/components/ui/bubble'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Message,
  MessageActions,
  MessageContent,
  MessageFooter,
  MessageHeader,
  MessageText,
} from '@adea-ai/ui/components/ui/message'
import { LockKeyhole, MessageSquareReply, Pencil, RotateCcw, Trash2 } from 'lucide-solid'
import { createEffect, createSignal, For, onCleanup, Show, untrack, type JSX } from 'solid-js'

import type { PrivateContentResolver } from './platform'
import { artifactAttachment } from './artifact-attachment'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { AvatarContent } from './conversation-avatar'
import type { RowSizeMemory } from './row-size-memory'

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

function senderLabel(message: MessageSummary, agents: ReadonlyMap<string, AgentSummary>) {
  if (message.sender.kind === 'user') return 'You'
  if (message.sender.kind === 'system') return 'Adea'
  const agentId = message.sender.agentId
  return (agentId ? agents.get(agentId)?.name : undefined) ?? 'Agent'
}

type PrivateContentIdentity = Readonly<{
  contentRefId: string
  resolver: PrivateContentResolver
  workspaceId: string
}>

type PrivateContentResolution = PrivateContentIdentity &
  Readonly<{ status: 'loading' | 'unavailable' } | { plaintext: string; status: 'resolved' }>

function samePrivateContentIdentity(left: PrivateContentIdentity, right: PrivateContentIdentity) {
  return (
    left.resolver === right.resolver &&
    left.workspaceId === right.workspaceId &&
    left.contentRefId === right.contentRefId
  )
}

function PrivateMessageBody(props: {
  message: MessageSummary
  privateContent?: PrivateContentResolver
}) {
  const [resolution, setResolution] = createSignal<PrivateContentResolution>()
  const currentIdentity = (): PrivateContentIdentity | undefined => {
    const contentRefId = props.message.bodyContentRefId
    const resolver = props.privateContent
    if (!contentRefId || props.message.bodyText || !resolver) return
    return { contentRefId, resolver, workspaceId: props.message.workspaceId }
  }
  const currentResolution = () => {
    const identity = currentIdentity()
    const value = resolution()
    return identity && value && samePrivateContentIdentity(identity, value) ? value : undefined
  }
  const resolvedBody = () => {
    const value = currentResolution()
    return value?.status === 'resolved' ? value.plaintext : null
  }
  const resolutionState = () => {
    if (!props.privateContent) return 'unavailable'
    return currentResolution()?.status === 'unavailable' ? 'unavailable' : 'loading'
  }

  createEffect(() => {
    let active = true
    onCleanup(() => {
      active = false
    })
    const identity = currentIdentity()
    if (!identity) {
      setResolution(undefined)
      return
    }
    setResolution({ ...identity, status: 'loading' })
    void identity.resolver
      .read({ contentId: identity.contentRefId, workspaceId: identity.workspaceId })
      .then(({ plaintext }) => {
        if (!active) return
        setResolution({ ...identity, plaintext, status: 'resolved' })
      })
      .catch(() => {
        if (active) setResolution({ ...identity, status: 'unavailable' })
      })
  })

  return (
    <Show
      when={!(props.message.bodyContentRefId && !props.message.bodyText && !resolvedBody())}
      fallback={
        <div
          class="border-border bg-background mt-2 flex items-center gap-2.5 rounded-lg border p-2.5"
          role={resolutionState() === 'unavailable' ? 'alert' : 'status'}
        >
          <LockKeyhole aria-hidden="true" />
          <div class="grid min-w-0 gap-0.5">
            <strong>
              {resolutionState() === 'loading'
                ? 'Opening private content…'
                : 'Private content unavailable'}
            </strong>
            <span class="text-muted-foreground text-xs">
              {props.privateContent
                ? 'This device is not currently authorized for this content.'
                : 'Open this conversation on its authorized desktop device.'}
            </span>
          </div>
        </div>
      }
    >
      <SharedMessageBody text={props.message.bodyText ?? resolvedBody() ?? ''} />
    </Show>
  )
}

function ArtifactAttachments(props: {
  artifacts: ReadonlyMap<string, ArtifactSummary>
  artifactIds: readonly string[]
}) {
  return (
    <AttachmentList aria-label="Attachments">
      <For each={props.artifactIds}>
        {(artifactId) => (
          <li class="min-w-0">
            <Attachment variant="card" {...artifactAttachment(props.artifacts.get(artifactId))} />
          </li>
        )}
      </For>
    </AttachmentList>
  )
}

/**
 * The body as written. Plain text goes through the shared reader, which draws
 * fenced code as a CodeBlock that copies the source exactly; any other body
 * (a private content reference, a sealed body) is `PrivateMessageBody`'s.
 */
function RowBody(props: { message: MessageSummary; privateContent?: PrivateContentResolver }) {
  return (
    <Show
      when={props.message.bodyText}
      fallback={
        <PrivateMessageBody message={props.message} privateContent={props.privateContent} />
      }
    >
      {(text) => <MessageText text={text()} />}
    </Show>
  )
}

export function MessageRow(props: {
  /** Memoized id-keyed lookup — one map per surface, shared across all rows. */
  agents: ReadonlyMap<string, AgentSummary>
  artifacts: ReadonlyMap<string, ArtifactSummary>
  highlighted?: boolean
  message: MessageSummary
  onDelete?: () => void
  onEdit?: () => void
  onOpenTask?: (taskId: string) => void
  onOpenThread?: (messageId: string) => void
  /** Fires on hover/focus of the thread affordance — prefetch before click. */
  onThreadIntent?: (messageId: string) => void
  privateContent?: PrivateContentResolver
  pending?: boolean
  retry?: () => void
  /**
   * The transcript's remembered row sizes. A row reserves the size it last had
   * instead of the primitive's estimate, so a rebuilt transcript lays out as it
   * did when its reading position was saved.
   */
  rowSizes?: RowSizeMemory
  task?: TaskSummary
  /** What this message addressed, shown under its body (group conversations). */
  turns?: JSX.Element
}) {
  const own = () => props.message.sender.kind === 'user'
  const label = () => senderLabel(props.message, props.agents)
  const senderAgent = () => {
    const agentId = props.message.sender.kind === 'agent' ? props.message.sender.agentId : undefined
    return agentId ? props.agents.get(agentId) : undefined
  }
  const time = () => (
    <time datetime={props.message.createdAt}>
      {timeFormatter.format(new Date(props.message.createdAt))}
    </time>
  )
  // Read once: the reservation only matters until the row first renders, after
  // which the engine's own remembered size (`auto`) takes over. The size is a
  // measurement, so it reaches `conventional-message-row--reserved` through a
  // custom property on the row's own wrapper.
  const reservedBlockSize = untrack(() => props.rowSizes?.size(props.message.id))
  const reserveSize = (element: HTMLElement) => {
    if (reservedBlockSize !== undefined)
      element.style.setProperty('--message-row-block-size', `${reservedBlockSize}px`)
  }
  const trackSize = (element: HTMLElement) => {
    const rowSizes = untrack(() => props.rowSizes)
    if (rowSizes)
      onCleanup(
        rowSizes.observe(
          element,
          untrack(() => props.message.id)
        )
      )
  }
  const canOpenThread = () =>
    Boolean(props.onOpenThread) && !props.message.threadRootMessageId && !props.message.deleted

  const body = () => (
    <Show
      when={!props.message.deleted}
      fallback={<p class="text-muted-foreground italic">Message deleted</p>}
    >
      <RowBody message={props.message} privateContent={props.privateContent} />
      {props.turns}
    </Show>
  )
  const retryButton = () => (
    <Show when={props.retry}>
      <Button type="button" variant="ghost" size="2xs" onClick={() => props.retry?.()}>
        <RotateCcw />
        Retry
      </Button>
    </Show>
  )
  const extras = () => (
    <>
      <Show when={props.message.artifactIds.length}>
        <ArtifactAttachments artifacts={props.artifacts} artifactIds={props.message.artifactIds} />
      </Show>
      <Show when={props.task}>
        {(task) => (
          <div>
            <Button type="button" onClick={() => props.onOpenTask?.(task().id)}>
              Task · {task().title}
            </Button>
          </div>
        )}
      </Show>
    </>
  )

  return (
    <div
      ref={reserveSize}
      data-highlighted={props.highlighted || undefined}
      class={
        cn(
          props.highlighted && 'bg-primary-subtle rounded-lg',
          reservedBlockSize !== undefined && 'conventional-message-row--reserved'
        ) || undefined
      }
    >
      <Message
        role={own() ? 'user' : props.message.sender.kind === 'system' ? 'system' : 'assistant'}
        label={label()}
        streaming={props.pending}
        anchorId={props.message.id}
        data-message-id={props.message.id}
        ref={trackSize}
        tabindex={props.highlighted ? -1 : undefined}
      >
        <Show
          when={own()}
          fallback={
            <>
              <MessageHeader
                avatar={
                  <ConversationAvatar kind={props.message.sender.kind}>
                    <AvatarContent
                      kind={props.message.sender.kind}
                      avatarRef={senderAgent()?.avatarRef}
                    />
                  </ConversationAvatar>
                }
                time={time()}
              >
                {label()}
              </MessageHeader>
              <MessageContent>
                {body()}
                {extras()}
              </MessageContent>
            </>
          }
        >
          <Bubble
            state={props.pending ? 'pending' : props.retry ? 'failed' : 'sent'}
            status={props.pending ? 'Sending…' : props.retry ? 'Not sent' : undefined}
            statusAction={retryButton()}
          >
            {body()}
          </Bubble>
          {extras()}
        </Show>
        <MessageFooter class={own() ? 'justify-end' : undefined}>
          <Show when={own()}>{time()}</Show>
          <Show when={props.message.editedAt}>
            <span>edited</span>
          </Show>
          <Show when={!own() && props.pending}>
            <span role="status">Sending…</span>
          </Show>
          <MessageActions>
            <Show when={canOpenThread()}>
              <Button
                type="button"
                variant="ghost"
                size="2xs"
                onClick={() => props.onOpenThread?.(props.message.id)}
                onPointerEnter={() => props.onThreadIntent?.(props.message.id)}
                onFocus={() => props.onThreadIntent?.(props.message.id)}
              >
                <MessageSquareReply />
                Thread
              </Button>
            </Show>
            <Show when={props.onEdit && !props.message.deleted}>
              <Button type="button" variant="ghost" size="2xs" onClick={() => props.onEdit?.()}>
                <Pencil />
                Edit
              </Button>
            </Show>
            <Show when={props.onDelete && !props.message.deleted}>
              <Button type="button" variant="ghost" size="2xs" onClick={() => props.onDelete?.()}>
                <Trash2 />
                Delete
              </Button>
            </Show>
            <Show when={!own()}>{retryButton()}</Show>
          </MessageActions>
        </MessageFooter>
      </Message>
    </div>
  )
}
