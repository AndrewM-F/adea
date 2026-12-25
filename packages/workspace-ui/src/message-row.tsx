import {
  octyProactiveKindOf,
  type AgentSummary,
  type ArtifactSummary,
  type OpenedMessage,
  type TaskSummary,
} from '@adea-ai/types'
import { MessageBody as SharedMessageBody } from '@adea-ai/ui/components/conversation'
import { Attachment, AttachmentList } from '@adea-ai/ui/components/ui/attachment'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Bubble } from '@adea-ai/ui/components/ui/bubble'
import { Button } from '@adea-ai/ui/components/ui/button'
import {
  Message,
  MessageAction,
  MessageActions,
  MessageCopyAction,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from '@adea-ai/ui/components/ui/message'
import { LockKeyhole, MessageSquareReply, Pencil, RotateCcw, Trash2 } from '@lucide/solid'
import {
  children as resolveChildren,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
  untrack,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { ReadAloudButton, type VoiceClient } from '@adea-ai/app-framework/voice'
import type { PrivateContentResolver } from './platform'
import { artifactAttachment } from './artifact-attachment'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { agentAvatarSrc } from './agent-avatars'
import { ConversationAvatar } from './conversation-avatar'
import { settleReplyFigures } from './reply-figures'
import { OctyBriefCard } from './octy-brief-card'
import type { RowSizeMemory } from './row-size-memory'
import { staticIcon } from './static-icon'

// Every row with a thread action draws this icon; it is built once and copied.
const threadIcon = staticIcon(MessageSquareReply)

const timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

/** The brief or check-in an `octy.*` product message carries (adea#446), if it is one. */
function proactiveKind(message: OpenedMessage) {
  return message.sender.kind === 'system' ? octyProactiveKindOf(message.sender.systemId) : undefined
}

/** The workspace lead, who speaks Octy's brief and check-ins. */
const leadOf = (agents: ReadonlyMap<string, AgentSummary>) =>
  [...agents.values()].find((agent) => agent.isWorkspaceLead)

function senderLabel(message: OpenedMessage, agents: ReadonlyMap<string, AgentSummary>) {
  if (message.sender.kind === 'user') return 'You'
  if (proactiveKind(message)) return leadOf(agents)?.name ?? 'Octy'
  if (message.sender.kind === 'system') return 'ADEA'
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

// Opened private bodies, per resolver, so a remounted row (a channel switch
// back, a transcript re-render) shows its text at once instead of flashing the
// lock placeholder and making another IPC round trip. Bounded, oldest first;
// a new resolver (sign-out, authority change) starts an empty cache.
const PRIVATE_BODY_CACHE_LIMIT = 500
const openedPrivateBodies = new WeakMap<PrivateContentResolver, Map<string, string>>()

function privateBodyKey(identity: PrivateContentIdentity) {
  return `${identity.workspaceId}\u0000${identity.contentRefId}`
}

function cachedPrivateBody(identity: PrivateContentIdentity): string | undefined {
  return openedPrivateBodies.get(identity.resolver)?.get(privateBodyKey(identity))
}

function rememberPrivateBody(identity: PrivateContentIdentity, plaintext: string) {
  let bodies = openedPrivateBodies.get(identity.resolver)
  if (!bodies) openedPrivateBodies.set(identity.resolver, (bodies = new Map()))
  const key = privateBodyKey(identity)
  bodies.delete(key)
  bodies.set(key, plaintext)
  if (bodies.size > PRIVATE_BODY_CACHE_LIMIT) bodies.delete(bodies.keys().next().value!)
}

function PrivateMessageBody(props: {
  message: OpenedMessage
  privateContent?: PrivateContentResolver
  format: 'plain' | 'markdown'
}) {
  const [resolution, setResolution] = createSignal<PrivateContentResolution>()
  // Compared by value: a refetched message object with the same content
  // reference must not reset the row to loading.
  const currentIdentity = createMemo<PrivateContentIdentity | undefined>(
    () => {
      const contentRefId = props.message.bodyContentRefId
      const resolver = props.privateContent
      if (!contentRefId || props.message.bodyText || !resolver) return
      return { contentRefId, resolver, workspaceId: props.message.workspaceId }
    },
    {
      equals: (left, right) =>
        left === right || (!!left && !!right && samePrivateContentIdentity(left, right)),
    }
  )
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

  createEffect(currentIdentity, (identity) => {
    let active = true
    const stop = () => {
      active = false
    }
    if (!identity) {
      setResolution(undefined)
      return
    }
    const cached = cachedPrivateBody(identity)
    if (cached !== undefined) {
      setResolution({ ...identity, plaintext: cached, status: 'resolved' })
      return
    }
    setResolution({ ...identity, status: 'loading' })
    void identity.resolver
      .read({ contentId: identity.contentRefId, workspaceId: identity.workspaceId })
      .then(({ plaintext }) => {
        rememberPrivateBody(identity, plaintext)
        if (!active) return
        setResolution({ ...identity, plaintext, status: 'resolved' })
      })
      .catch(() => {
        if (active) setResolution({ ...identity, status: 'unavailable' })
      })
    return stop
  })

  /** Sealed for the workspace's devices, and this one holds no key: said, never an empty bubble. */
  const locked = () => Boolean(props.message.bodySealed) && !props.message.bodyText

  return (
    <Show
      when={!(props.message.bodyContentRefId && !props.message.bodyText && !resolvedBody())}
      fallback={
        <div
          class="border-border bg-background mt-2 flex items-center gap-2.5 rounded-lg border p-2.5"
          role="status"
        >
          <LockKeyhole aria-hidden="true" />
          <div class="grid min-w-0 gap-0.5">
            <strong>
              <Show
                when={resolutionState() === 'loading'}
                fallback={<>Private content unavailable</>}
              >
                <Spinner size="inline" label="Opening private content" />
              </Show>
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
      <Show
        when={!locked()}
        fallback={
          <span class="text-muted-foreground flex items-center gap-1.5 text-sm">
            <LockKeyhole aria-hidden="true" class="size-3.5 shrink-0" />
            Can’t be read on this device
          </span>
        }
      >
        <SharedMessageBody
          text={replyText(props.message.bodyText ?? resolvedBody() ?? '', props.format)}
          format={props.format}
        />
      </Show>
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

/** An agent's reply, with any figure value that only says "checking..." shown as not checked. */
const replyText = (text: string, format: 'plain' | 'markdown' | undefined) =>
  format === 'markdown' ? settleReplyFigures(text) : text

/**
 * The body as written. An agent's reply reads as Markdown, so its
 * tables, alerts, task lists and chart, stats and diff fences draw as such; a person's own message
 * stays plain text with its fenced code drawn as a CodeBlock that copies the source exactly. Any
 * other body (a private content reference, a sealed body) is `PrivateMessageBody`'s.
 */
function RowBody(props: { message: OpenedMessage; privateContent?: PrivateContentResolver }) {
  // Read once: who wrote a message does not change, and the shared body picks its renderer once.
  const format = untrack(() => (props.message.sender.kind === 'user' ? 'plain' : 'markdown'))
  return (
    <Show
      when={props.message.bodyText}
      fallback={
        <PrivateMessageBody
          message={props.message}
          privateContent={props.privateContent}
          format={format}
        />
      }
    >
      {(text) => <SharedMessageBody text={replyText(text(), format)} format={format} />}
    </Show>
  )
}

/**
 * The shared header reads `avatar` and `time` twice each (to decide whether to
 * draw them, then to draw them), and a JSX prop is built on each read. Built once
 * here, both reads get the same nodes instead of a detached second avatar and
 * time per row that the reactive graph kept alive for the life of the row.
 */
function RowHeader(props: { avatar: JSX.Element; time: JSX.Element; children: JSX.Element }) {
  const avatar = resolveChildren(() => props.avatar)
  const time = resolveChildren(() => props.time)
  return (
    <MessageHeader avatar={avatar()} time={time()}>
      {props.children}
    </MessageHeader>
  )
}

export function MessageRow(props: {
  /** Memoized id-keyed lookup — one map per surface, shared across all rows. */
  agents: ReadonlyMap<string, AgentSummary>
  artifacts: ReadonlyMap<string, ArtifactSummary>
  highlighted?: boolean
  message: OpenedMessage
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
   * The message is in the conversation, but what it asked for never ran: its lead turn was refused
   * before anything started. It reads "Not sent", like a send that failed; `retry`, when given,
   * tries it again.
   */
  notSent?: boolean
  /**
   * The transcript's remembered row sizes. A row reserves the size it last had
   * instead of the primitive's estimate, so a rebuilt transcript lays out as it
   * did when its reading position was saved.
   */
  rowSizes?: RowSizeMemory
  task?: TaskSummary
  /** What this message addressed, shown under its body (group conversations). */
  turns?: JSX.Element
  /** Read aloud on agent replies; omitted, the action is not offered. */
  voice?: VoiceClient
}) {
  const own = () => props.message.sender.kind === 'user'
  const failed = () => Boolean(props.retry) || props.notSent === true
  const label = () => senderLabel(props.message, props.agents)
  const senderAgent = () => {
    if (proactiveKind(props.message)) return leadOf(props.agents)
    const agentId = props.message.sender.kind === 'agent' ? props.message.sender.agentId : undefined
    return agentId ? props.agents.get(agentId) : undefined
  }
  const briefKind = () => {
    const kind = proactiveKind(props.message)
    return kind === 'brief' || kind === 'check_in' ? kind : undefined
  }
  const time = () => (
    <time datetime={props.message.createdAt} class="whitespace-nowrap">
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
  // The ref only starts the observation; its cleanup belongs to the row's own
  // scope, since a ref callback cannot register one.
  let stopTracking: (() => void) | undefined
  onCleanup(() => stopTracking?.())
  const trackSize = (element: HTMLElement) => {
    const rowSizes = untrack(() => props.rowSizes)
    if (!rowSizes) return
    stopTracking?.()
    stopTracking = rowSizes.observe(
      element,
      untrack(() => props.message.id)
    )
  }
  const canOpenThread = () =>
    Boolean(props.onOpenThread) && !props.message.threadRootMessageId && !props.message.deleted

  const body = () => (
    <Show
      when={!props.message.deleted}
      fallback={<p class="text-muted-foreground italic">Message deleted</p>}
    >
      <Show
        when={briefKind()}
        fallback={<RowBody message={props.message} privateContent={props.privateContent} />}
      >
        {(kind) => (
          <OctyBriefCard kind={kind()} createdAt={props.message.createdAt}>
            <RowBody message={props.message} privateContent={props.privateContent} />
          </OctyBriefCard>
        )}
      </Show>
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
          <div class="max-w-full min-w-0">
            <Button
              type="button"
              class="max-w-full"
              title={task().title}
              onClick={() => props.onOpenTask?.(task().id)}
            >
              <span class="truncate">Task · {task().title}</span>
            </Button>
          </div>
        )}
      </Show>
    </>
  )

  return (
    <div
      ref={reserveSize}
      data-highlighted={props.highlighted ? 'true' : undefined}
      class={
        cn(
          props.highlighted && 'bg-primary-subtle rounded-lg',
          reservedBlockSize !== undefined && 'conventional-message-row--reserved'
        ) || undefined
      }
    >
      <Message
        role={
          own()
            ? 'user'
            : props.message.sender.kind === 'system' && !proactiveKind(props.message)
              ? 'system'
              : 'assistant'
        }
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
              <RowHeader
                avatar={
                  <ConversationAvatar
                    kind={proactiveKind(props.message) ? 'agent' : props.message.sender.kind}
                    avatarRef={agentAvatarSrc(senderAgent())}
                  />
                }
                time={time()}
              >
                {label()}
              </RowHeader>
              <MessageContent>
                {body()}
                {extras()}
              </MessageContent>
            </>
          }
        >
          <Bubble
            state={props.pending ? 'pending' : failed() ? 'failed' : 'sent'}
            status={
              props.pending ? (
                <Spinner size="inline" label="Sending" />
              ) : failed() ? (
                'Not sent'
              ) : undefined
            }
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
            <Spinner size="inline" label="Sending" />
          </Show>
          <MessageActions>
            <Show when={!props.message.deleted && props.message.bodyText}>
              {(text) => <MessageCopyAction text={text()} />}
            </Show>
            <Show
              when={
                props.voice &&
                !own() &&
                props.message.sender.kind !== 'system' &&
                !props.message.deleted &&
                !props.pending &&
                props.message.bodyText
              }
            >
              {(text) => <ReadAloudButton client={props.voice} text={() => text()} />}
            </Show>
            <Show when={canOpenThread()}>
              <MessageAction
                label="Thread"
                onClick={() => props.onOpenThread?.(props.message.id)}
                onPointerEnter={() => props.onThreadIntent?.(props.message.id)}
                onFocus={() => props.onThreadIntent?.(props.message.id)}
              >
                {threadIcon()}
              </MessageAction>
            </Show>
            <Show when={props.onEdit && !props.message.deleted}>
              <MessageAction label="Edit" onClick={() => props.onEdit?.()}>
                <Pencil />
              </MessageAction>
            </Show>
            <Show when={props.onDelete && !props.message.deleted}>
              <MessageAction label="Delete" onClick={() => props.onDelete?.()}>
                <Trash2 />
              </MessageAction>
            </Show>
            <Show when={!own()}>{retryButton()}</Show>
          </MessageActions>
        </MessageFooter>
      </Message>
    </div>
  )
}
