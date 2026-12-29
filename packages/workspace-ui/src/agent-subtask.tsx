import type { JSX } from '@solidjs/web'
import {
  MachineNotConnectedError,
  type AgentHqApiClient,
  type ApiLeadTurnChild,
} from '@adea-ai/api-client'
import { ChatInput } from '@adea-ai/dev-view/chat/chat-input'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { createMemo, createSignal, Show } from 'solid-js'

import { leadChildName, leadChildStateLabel } from './lead-child-jobs-state'
import { useLeadTurnEvents } from './lead-turn-events'
import { LeadTurnTranscript } from './lead-turn-transcript'

export type AgentSubtaskPort = Pick<AgentHqApiClient, 'leadSessionEvents' | 'messageLeadChild'>

/** A brief longer than this, or than four lines, starts clamped behind "Show more". */
const HANDOFF_CHARS = 200
const HANDOFF_LINES = 4

/** Whether the lead's brief is long enough to start clamped. */
export function isLongHandoff(text: string): boolean {
  return text.length > HANDOFF_CHARS || text.split('\n').length > HANDOFF_LINES
}

/**
 * What the lead asked the job to do, as a small quote held to four lines: the job's own run and
 * result below it are what the subtask is for.
 */
function Handoff(props: { name: string; text: string }) {
  const [open, setOpen] = createSignal(false)
  const long = () => isLongHandoff(props.text)
  return (
    <figure class="workspace-subtask__handoff" aria-label="Handoff from Octy">
      <figcaption class="truncate text-xs text-muted-foreground">
        Octy asked {props.name}
      </figcaption>
      <blockquote
        class={`m-0 text-xs wrap-anywhere whitespace-pre-line ${long() && !open() ? 'line-clamp-4' : ''}`}
        data-clamped={long() && !open() ? '' : undefined}
      >
        {props.text}
      </blockquote>
      <Show when={long()}>
        <div>
          <Button
            size="2xs"
            variant="link"
            aria-expanded={open() ? 'true' : 'false'}
            onClick={() => setOpen(!open())}
          >
            {open() ? 'Show less' : 'Show more'}
          </Button>
        </div>
      </Show>
    </figure>
  )
}

/** A child job takes a reply only while its run is in progress. */
const REPLYABLE: ReadonlySet<ApiLeadTurnChild['state']> = new Set(['running', 'awaiting_input'])

/** One id per message; a retry of the same draft repeats it, so it is never delivered twice. */
function newRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return `pi-child-message:${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/**
 * A failed reply in plain words. The relay client's refusal is matched by its code, not its class,
 * so Agent view's static graph stays clear of the relay lead client.
 */
function replyErrorMessage(name: string, error: unknown): string {
  if (error instanceof MachineNotConnectedError) return 'Connect one of your machines to reply.'
  const code = (error as { code?: unknown } | undefined)?.code
  if (code === 'PI_CHILD_NOT_RUNNING')
    return `${name} has finished, so it can't take a reply. Ask Octy in the conversation instead.`
  if (code === 'RELAY_CHILD_MESSAGE_FORBIDDEN')
    return 'Only the person who started this turn can reply to its agents.'
  return 'Your reply could not be sent. Try again.'
}

/**
 * One child job of a lead turn as its own chat: what the lead asked it to do, its own run as a
 * transcript (its messages, tool steps and the replies people sent it), and a reply box. A reply
 * is steered into the job's run while it is in progress; a finished job takes none.
 */
export function AgentSubtask(props: {
  client: AgentSubtaskPort
  workspaceId: string
  dispatchId: string
  /** The lead turn's prompt message: the subtask and its replies are sealed under it. */
  messageId: string
  child: ApiLeadTurnChild
  /** What the lead asked this job to do, once the lead's events carry it. */
  handoff: string | undefined
  onOpenSession?: (runtimeSessionId: string) => void
  renderAgentPane?: (runtimeSessionId: string) => JSX.Element
  /** This job's own cancel; absent while it cannot be cancelled from here. */
  cancel: Readonly<{ available: true }> | Readonly<{ available: false; reason: string }>
  onCancel: () => void
}) {
  const name = () => leadChildName(props.child)
  // A memo, so a poll that re-reads the same child keeps its stream.
  const runtimeSessionId = createMemo(() => props.child.runtimeSessionId)
  const messageId = createMemo(() => props.messageId)
  // The child's own run, read from the main machine once the child has a session.
  const source = createMemo(() => {
    const sessionId = runtimeSessionId()
    if (!sessionId) return undefined
    return props.client.leadSessionEvents(props.workspaceId, {
      runtimeSessionId: sessionId,
      messageId: messageId(),
    })
  })
  const stream = createMemo(() => (source() ? runtimeSessionId() : undefined))
  const thread = useLeadTurnEvents({ dispatchId: stream, source })
  const [draft, setDraft] = createSignal('')
  const [error, setError] = createSignal<string | null>(null)
  createNoticeToast(error, { key: 'agent-child-reply-error' })
  let attempt: Readonly<{ text: string; requestId: string }> | undefined
  const replyable = () => REPLYABLE.has(props.child.state)
  const send = async () => {
    const text = draft().trim()
    if (!text) return
    if (attempt?.text !== text) attempt = { text, requestId: newRequestId() }
    setError(null)
    try {
      await props.client.messageLeadChild(props.workspaceId, {
        dispatchId: props.dispatchId,
        delegationId: props.child.delegationId,
        messageId: props.messageId,
        requestId: attempt.requestId,
        text,
      })
      attempt = undefined
      // What was typed while it was sent is the next reply.
      if (draft().trim() === text) setDraft('')
    } catch (failure) {
      setError(replyErrorMessage(name(), failure))
    }
  }
  return (
    <section aria-label={`Subtask: ${name()}`} class="workspace-subtask">
      <div class="workspace-subtask__sub">
        <span class="min-w-0 truncate text-sm font-medium" title={name()}>
          {name()}
        </span>
        <Badge variant="outline">{leadChildStateLabel(props.child.state)}</Badge>
        <span class="workspace-subtask__actions">
          <Show when={props.onOpenSession && runtimeSessionId()}>
            {(sessionId) => (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Open in Dev: ${name()}`}
                onClick={() => props.onOpenSession?.(sessionId())}
              >
                Open in Dev
              </Button>
            )}
          </Show>
          <Show when={props.cancel.available}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Cancel job: ${name()}`}
              onClick={() => props.onCancel()}
            >
              Cancel job
            </Button>
          </Show>
        </span>
      </div>
      <Show when={props.handoff}>
        {(objective) => <Handoff name={name()} text={objective()} />}
      </Show>
      <div class="workspace-subtask__log">
        <Show
          when={runtimeSessionId()}
          fallback={
            <p class="m-0 px-4 py-3 text-sm wrap-anywhere text-muted-foreground" role="status">
              {name()} hasn't started yet.
            </p>
          }
        >
          {(sessionId) => (
            <>
              {props.renderAgentPane?.(sessionId())}
              <LeadTurnTranscript events={thread.events()} state={thread.state()} clampProse />
            </>
          )}
        </Show>
      </div>
      {/* A reply being written when the job ends keeps its box: sending it says where to ask. */}
      <Show when={replyable() || draft().trim()}>
        <ChatInput
          label={`Reply to ${name()}`}
          value={draft()}
          onValueChange={(value) => {
            setDraft(value)
            setError(null)
          }}
          onSubmit={send}
          placeholder={`Reply to ${name()}…`}
          submitLabel="Reply"
          inputLabel={`Reply to ${name()}`}
        />
      </Show>
    </section>
  )
}
