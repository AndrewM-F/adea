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
import { scrollMotion } from './scroll-motion'
import type { PrivateContentResolver } from './platform'
import { artifactAttachment } from './artifact-attachment'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { agentAvatarSrc } from './agent-avatars'
import { ConversationAvatar } from './conversation-avatar'
import { settleReplyFigures } from './reply-figures'
import { OctyBriefCard } from './octy-brief-card'
import type { RowSizeMemory } from './row-size-memory'
import { machineSelection } from './machine-selection'
import { staticIcon } from './static-icon'
import { deviceDateFormat } from './device-date-format'

// Every row with a thread action draws this icon; it is built once and copied.
const threadIcon = staticIcon(MessageSquareReply)

const timeFormatter = deviceDateFormat('message-time', { hour: 'numeric', minute: '2-digit' })

const TIME_TEXT_CACHE_LIMIT = 2048
const formattedTimes = new WeakMap<Intl.DateTimeFormat, Map<string, string>>()

/** The row's time as the device reads it, reusing the text for an unchanged instant and zone. */
function messageTime(createdAt: string): string {
  const formatter = timeFormatter()
  let times = formattedTimes.get(formatter)
  if (!times) formattedTimes.set(formatter, (times = new Map()))
  const cached = times.get(createdAt)
  if (cached !== undefined) return cached
  const formatted = formatter.format(new Date(createdAt))
  if (times.size >= TIME_TEXT_CACHE_LIMIT) {
    const oldest = times.keys().next().value
    if (oldest !== undefined) times.delete(oldest)
  }
  times.set(createdAt, formatted)
  return formatted
}

/** The brief or check-in an `octy.*` product message carries (adea#446), if it is one. */
function proactiveKind(sender: OpenedMessage['sender']) {
  return sender.kind === 'system' ? octyProactiveKindOf(sender.systemId) : undefined
}

/** The workspace lead, who speaks Octy's brief and check-ins. */
const leadOf = (agents: ReadonlyMap<string, AgentSummary>) => {
  for (const agent of agents.values()) if (agent.isWorkspaceLead) return agent
  return undefined
}

const attachmentPropsByArtifact = new WeakMap<
  ArtifactSummary,
  ReturnType<typeof artifactAttachment>
>()
const UNAVAILABLE_ATTACHMENT = artifactAttachment(undefined)

/** The shared Attachment props for an Artifact, projected once per immutable record. */
function attachmentOf(artifact: ArtifactSummary | undefined) {
  if (!artifact) return UNAVAILABLE_ATTACHMENT
  let attachment = attachmentPropsByArtifact.get(artifact)
  if (!attachment)
    attachmentPropsByArtifact.set(artifact, (attachment = artifactAttachment(artifact)))
  return attachment
}

// A refetched transcript carries fresh arrays and records with the same values; these keep the
// row's existing keys and DOM instead of re-keying every attachment on an unchanged refresh.
const sameArtifactIds = (left: readonly string[], right: readonly string[]) => {
  if (left === right) return true
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1)
    if (left[index] !== right[index]) return false
  return true
}

const sameAttachment = (
  left: ReturnType<typeof artifactAttachment>,
  right: ReturnType<typeof artifactAttachment>
) =>
  left === right ||
  (left.kind === right.kind &&
    left.name === right.name &&
    left.size === right.size &&
    left.status === right.status &&
    left.statusLabel === right.statusLabel)

type MessageFields = Readonly<{
  senderKind: OpenedMessage['sender']['kind']
  senderUserId: string | undefined
  senderAgentId: string | undefined
  proactive: ReturnType<typeof proactiveKind>
  deleted: boolean
  createdAt: string
  id: string
  threadRootId: string | undefined
}>

const sameMessageFields = (left: MessageFields, right: MessageFields) =>
  left.senderKind === right.senderKind &&
  left.senderUserId === right.senderUserId &&
  left.senderAgentId === right.senderAgentId &&
  left.proactive === right.proactive &&
  left.deleted === right.deleted &&
  left.createdAt === right.createdAt &&
  left.id === right.id &&
  left.threadRootId === right.threadRootId

// Static class strings for the row wrapper's four states, so selection and mount do not rebuild
// them through cn for every row.
const ROW_HIGHLIGHTED_CLASS = cn('bg-primary-subtle rounded-lg')
const ROW_RESERVED_CLASS = cn('conventional-message-row--reserved')
const ROW_HIGHLIGHTED_RESERVED_CLASS = cn(
  'bg-primary-subtle rounded-lg',
  'conventional-message-row--reserved'
)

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
// a new resolver starts an empty cache, and so does another account: the desktop's
// resolver lives as long as the window (`forgetPrivateBodies`).
const PRIVATE_BODY_CACHE_LIMIT = 500
let openedPrivateBodies = new WeakMap<PrivateContentResolver, Map<string, string>>()

/**
 * Travels to a search hit. Rows that were never drawn have a guessed height, so the place the
 * smooth scroll aimed for can be off once the rows around the hit are drawn: it is corrected where
 * the scroll ends, unless the reader has taken over by then.
 */
export function scrollToSearchHit(row: HTMLElement) {
  const travel = new AbortController()
  const { signal } = travel
  const stop = () => travel.abort()
  for (const input of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
    document.addEventListener(input, stop, { capture: true, passive: true, signal })
  setTimeout(stop, 5_000)
  document.addEventListener(
    'scrollend',
    ({ target }) => {
      if (target instanceof Element && target.contains(row))
        row.scrollIntoView({ behavior: scrollMotion(), block: 'center' })
    },
    { capture: true, signal }
  )
  row.scrollIntoView({ behavior: scrollMotion(), block: 'center' })
  // The keyboard and a screen reader go along, or the hit is only a tint they cannot find. A person
  // already typing the next message keeps their place.
  if (!document.activeElement?.matches('input, textarea, [contenteditable]'))
    row.focus({ preventScroll: true })
}

/** Drops every opened private body, when another account takes over the window. */
export function forgetPrivateBodies() {
  openedPrivateBodies = new WeakMap()
}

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

/** How long a sealed body may still open: until the machine answers, then for the page read after. */
const SEALED_CONNECT_MS = 10_000
const SEALED_REREAD_MS = 1_000

function PrivateMessageBody(props: {
  message: OpenedMessage
  privateContent?: PrivateContentResolver
  format: 'plain' | 'markdown'
}) {
  const [resolution, setResolution] = createSignal<PrivateContentResolution>()
  const bodyText = createMemo(() => props.message.bodyText)
  const contentRefId = createMemo(() => props.message.bodyContentRefId)
  const workspaceId = createMemo(() => props.message.workspaceId)
  const artifactCount = createMemo(() => props.message.artifactIds.length)
  // Compared by value: a refetched message object with the same content
  // reference must not reset the row to loading.
  const currentIdentity = createMemo<PrivateContentIdentity | undefined>(
    () => {
      const contentId = contentRefId()
      const resolver = props.privateContent
      if (!contentId || bodyText() || !resolver) return
      return { contentRefId: contentId, resolver, workspaceId: workspaceId() }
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
  const resolvedBody = createMemo(() => {
    const value = currentResolution()
    return value?.status === 'resolved' ? value.plaintext : null
  })
  // A sealed body this device has not opened: the page is read again once its key arrives.
  const sealed = createMemo(
    () => props.message.bodySealed !== undefined && bodyText() === undefined
  )
  const [sealedWaited, setSealedWaited] = createSignal(false)
  createEffect(
    () =>
      sealed()
        ? machineSelection(workspaceId())
          ? SEALED_REREAD_MS
          : SEALED_CONNECT_MS
        : undefined,
    (wait) => {
      if (wait === undefined) return
      const timer = setTimeout(() => setSealedWaited(true), wait)
      return () => clearTimeout(timer)
    }
  )
  const empty = createMemo(
    () => (bodyText() ?? resolvedBody())?.trim() === '' && artifactCount() === 0
  )
  const resolutionState = createMemo(() => {
    if (sealed()) return 'loading'
    if (!props.privateContent) return 'unavailable'
    return currentResolution()?.status === 'unavailable' ? 'unavailable' : 'loading'
  })
  const settledText = createMemo(() => replyText(bodyText() ?? resolvedBody() ?? '', props.format))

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

  return (
    <Show
      when={!(sealed() && sealedWaited())}
      fallback={
        <span class="text-muted-foreground flex items-center gap-1.5 text-sm">
          <LockKeyhole aria-hidden="true" class="size-3.5 shrink-0" />
          Can’t be read on this device
        </span>
      }
    >
      <Show
        when={!sealed() && !(contentRefId() && !bodyText() && !resolvedBody())}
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
              <Show when={resolutionState() === 'unavailable'}>
                <span class="text-muted-foreground text-xs">
                  {props.privateContent
                    ? 'This device is not currently authorized for this content.'
                    : 'Open this conversation on its authorized desktop device.'}
                </span>
              </Show>
            </div>
          </div>
        }
      >
        <Show when={!empty()} fallback={<p class="text-muted-foreground italic">Empty message</p>}>
          <SharedMessageBody text={settledText()} format={props.format} />
        </Show>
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
        {(artifactId) => {
          const attachment = createMemo(() => attachmentOf(props.artifacts.get(artifactId)), {
            equals: sameAttachment,
          })
          return (
            <li class="min-w-0">
              <Attachment variant="card" {...attachment()} />
            </li>
          )
        }}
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
function RowBody(props: {
  message: OpenedMessage
  privateContent?: PrivateContentResolver
  readable?: string
}) {
  // Read once: who wrote a message does not change, and the shared body picks its renderer once.
  const format = untrack(() => (props.message.sender.kind === 'user' ? 'plain' : 'markdown'))
  return (
    <Show
      when={props.readable}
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
  /** The reader, where other people write too; without it every person's message is the reader's. */
  currentUserId?: string
  /** Which question this answers, when it does not directly follow it. */
  answering?: string
  highlighted?: boolean
  message: OpenedMessage
  onDelete?: () => void
  onEdit?: () => void
  onOpenTask?: (taskId: string) => void
  onOpenThread?: (messageId: string) => void
  /** Fires on hover/focus of the thread affordance — prefetch before click. */
  onThreadIntent?: (messageId: string) => void
  /** The writer's name, where the conversation knows its people. */
  personLabel?: string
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
  // One snapshot of the message's identity fields: a refetched row with the same values gates
  // every label, time and action below instead of re-running them through separate memos.
  const fields = createMemo<MessageFields>(
    () => {
      const message = props.message
      const sender = message.sender
      return {
        senderKind: sender.kind,
        senderUserId: sender.kind === 'user' ? sender.userId : undefined,
        senderAgentId: sender.kind === 'agent' ? sender.agentId : undefined,
        proactive: proactiveKind(sender),
        deleted: Boolean(message.deleted),
        createdAt: message.createdAt,
        id: message.id,
        threadRootId: message.threadRootMessageId,
      }
    },
    { equals: sameMessageFields }
  )
  const senderKind = () => fields().senderKind
  const proactive = () => fields().proactive
  const deleted = () => fields().deleted
  const createdAt = () => fields().createdAt
  const messageId = () => fields().id
  const threadRootMessageId = () => fields().threadRootId
  const editedAt = createMemo(() => props.message.editedAt)
  const own = createMemo(() => {
    const current = fields()
    return (
      current.senderKind === 'user' &&
      (!props.currentUserId ||
        props.pending === true ||
        current.senderUserId === props.currentUserId)
    )
  })
  const failed = () => Boolean(props.retry) || props.notSent === true
  const senderAgent = createMemo(() => {
    const current = fields()
    if (current.proactive) return leadOf(props.agents)
    return current.senderAgentId ? props.agents.get(current.senderAgentId) : undefined
  })
  const label = createMemo(() => {
    const current = fields()
    if (current.senderKind === 'user') return own() ? 'You' : (props.personLabel ?? 'Teammate')
    if (current.proactive) return senderAgent()?.name ?? 'Octy'
    if (current.senderKind === 'system') return 'ADEA'
    return senderAgent()?.name ?? 'Agent'
  })
  const briefKind = () => {
    const kind = proactive()
    return kind === 'brief' || kind === 'check_in' ? kind : undefined
  }
  // A deleted message keeps its body unread, as before: only a live row trims and settles it.
  const bodyText = createMemo(() => (fields().deleted ? undefined : props.message.bodyText))
  const readable = createMemo(() => {
    const text = bodyText()
    return text?.trim() ? text : undefined
  })
  let previousArtifactIds: readonly string[] | undefined
  const artifactIds = createMemo(() => {
    const next = props.message.artifactIds
    if (previousArtifactIds && sameArtifactIds(previousArtifactIds, next))
      return previousArtifactIds
    previousArtifactIds = next
    return next
  })
  const highlighted = createMemo(() => Boolean(props.highlighted))
  const time = () => (
    <time datetime={createdAt()} class="whitespace-nowrap">
      {messageTime(createdAt())}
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
  const canOpenThread = () => Boolean(props.onOpenThread) && !threadRootMessageId() && !deleted()

  const body = () => (
    <Show when={!deleted()} fallback={<p class="text-muted-foreground italic">Message deleted</p>}>
      <Show
        when={briefKind()}
        fallback={
          <RowBody
            message={props.message}
            privateContent={props.privateContent}
            readable={readable()}
          />
        }
      >
        {(kind) => (
          <OctyBriefCard kind={kind()} createdAt={createdAt()}>
            <RowBody
              message={props.message}
              privateContent={props.privateContent}
              readable={readable()}
            />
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
      <Show when={!deleted() && artifactIds().length}>
        <ArtifactAttachments artifacts={props.artifacts} artifactIds={artifactIds()} />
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
  const edited = () => (
    <Show when={editedAt()}>
      <span>edited</span>
    </Show>
  )
  const actions = () => (
    <MessageActions>
      <Show when={!deleted() && readable()}>{(text) => <MessageCopyAction text={text()} />}</Show>
      <Show
        when={props.voice && senderKind() === 'agent' && !deleted() && !props.pending && readable()}
      >
        {(text) => <ReadAloudButton client={props.voice} text={() => text()} />}
      </Show>
      <Show when={canOpenThread()}>
        <MessageAction
          label="Thread"
          onClick={() => props.onOpenThread?.(messageId())}
          onPointerEnter={() => props.onThreadIntent?.(messageId())}
          onFocus={() => props.onThreadIntent?.(messageId())}
        >
          {threadIcon()}
        </MessageAction>
      </Show>
      <Show when={props.onEdit && !deleted()}>
        <MessageAction label="Edit" onClick={() => props.onEdit?.()}>
          <Pencil />
        </MessageAction>
      </Show>
      <Show when={props.onDelete && !deleted()}>
        <MessageAction label="Delete" onClick={() => props.onDelete?.()}>
          <Trash2 />
        </MessageAction>
      </Show>
      <Show when={!own()}>{retryButton()}</Show>
    </MessageActions>
  )

  const reserved = reservedBlockSize !== undefined
  const rowClass = () =>
    highlighted()
      ? reserved
        ? ROW_HIGHLIGHTED_RESERVED_CLASS
        : ROW_HIGHLIGHTED_CLASS
      : reserved
        ? ROW_RESERVED_CLASS
        : undefined
  return (
    <div ref={reserveSize} data-highlighted={highlighted() ? 'true' : undefined} class={rowClass()}>
      <Message
        role={own() ? 'user' : senderKind() === 'system' && !proactive() ? 'system' : 'assistant'}
        label={label()}
        streaming={props.pending}
        anchorId={messageId()}
        data-message-id={messageId()}
        ref={trackSize}
        tabindex={highlighted() ? -1 : undefined}
      >
        <Show
          when={own()}
          fallback={
            <>
              <RowHeader
                avatar={
                  <ConversationAvatar
                    kind={proactive() ? 'agent' : senderKind()}
                    avatarRef={agentAvatarSrc(senderAgent())}
                  />
                }
                time={time()}
              >
                {label()}
              </RowHeader>
              <MessageContent>
                <Show when={props.answering}>
                  {(answering) => (
                    <p
                      class="text-muted-foreground m-0 truncate text-xs"
                      title={answering()}
                      data-answering=""
                    >
                      {answering()}
                    </p>
                  )}
                </Show>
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
          <Show
            when={own()}
            fallback={
              <>
                {edited()}
                <Show when={props.pending}>
                  <Spinner size="inline" label="Sending" />
                </Show>
                {actions()}
              </>
            }
          >
            {/* The time ends the row, so it keeps the bubble's edge while the actions are hidden. */}
            {actions()}
            {edited()}
            {time()}
          </Show>
        </MessageFooter>
      </Message>
    </div>
  )
}
