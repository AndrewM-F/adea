import { interactionContextDisabledReason } from './model/approval'
import { Clamp, isLongProse } from './clamp'
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'
import {
  chatPreferences,
  messageDateTimeLabel,
  messageTimeLabel,
  subscribeChatPreferences,
  type OutputDetail,
} from './chat-preferences'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { GitFork, Quote } from '@lucide/solid'
import { Bubble } from '@adea-ai/ui/components/ui/bubble'
import { Button } from '@adea-ai/ui/components/ui/button'
import { CodeBlock } from '@adea-ai/ui/components/ui/code-block'
import { Marker } from '@adea-ai/ui/components/ui/marker'
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageCopyAction,
  MessageFooter,
  MessageHeader,
  MessageText,
  placeCitationMarkers,
} from '@adea-ai/ui/components/ui/message'
import {
  Questionnaire,
  type QuestionnaireAnswers,
  type QuestionnaireQuestion,
  type QuestionnaireStatus,
} from '@adea-ai/ui/components/ui/questionnaire'
import { Trace, TraceDetail, TraceLine } from '@adea-ai/ui/components/ui/trace'
import {
  ChangeSummary,
  type ChangeSummaryFile,
} from '@adea-ai/ui/components/composites/change-summary'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'
import { ChatStart } from './chat-start'
import {
  ChainOfThought,
  ChainOfThoughtStep,
  type ChainOfThoughtStepStatus,
} from '@adea-ai/ui/components/composites/chain-of-thought'
import { messageCitations } from '@adea-ai/ui/components/composites/inline-citation'
import { formatDuration, Reasoning } from '@adea-ai/ui/components/composites/reasoning'
import { Sources, type Source } from '@adea-ai/ui/components/composites/sources'
import { TurnFold, turnFoldLabel } from '@adea-ai/ui/components/composites/turn-fold'
import {
  summarizeWork,
  WorkSummary,
  type WorkEntry as SummaryEntry,
} from '@adea-ai/ui/components/composites/work-summary'
import { AgentProgress } from '@adea-ai/app-ui/components/agent-progress'
import { MessageScroller } from '@adea-ai/app-ui/components/message-scroller'
import type {
  RuntimeEvent,
  RuntimeQuestionAnswer,
  RuntimeQuestionRequest,
  RuntimeSession,
} from '@adea-ai/types/dev-runtime'

import {
  eventRevealRequest,
  registerEventRevealConsumer,
  settleEventReveal,
} from '../history/event-reveal'
import {
  createChatPresentationIdentity,
  type PresentedStandaloneEntry,
  type PresentedTurn,
} from './model/identity'
import {
  createChatTurnFold,
  CHAT_ASSISTANT_TEXT_LIMIT,
  type ChatTurnApproval,
  type ChatTurnMethod,
  type ChatTurnNotice,
  type ChatTurnQuestion,
  type ChatTurnReasoning,
  type ChatTurnText,
} from './model/turns'
import {
  createTranscriptRowProjection,
  type ChatQuestions,
  type ChatResponseSource,
  type ChatTranscriptItem,
} from './presentation'
import type { TranscriptAccumulator } from './model'
import { transcriptHistoryNotice } from './model/transcript'
import { createEventTimeIndex } from './model/event-times'
import { titleWords, workTitle, type ChangedFile } from './model/work-log'
import {
  planTurnWork,
  turnWorkSpan,
  workStep,
  type WorkEntry,
  type WorkNode,
} from './model/work-view'
import { lifecycleKindWords } from './model/lifecycle'
import { ChatApproval } from './chat-approval'
import {
  CHAT_HISTORY_RAIL_GUTTER,
  CHAT_HISTORY_RAIL_MIN_ITEMS,
  ChatHistoryRail,
  type ChatHistoryRailItem,
} from './chat-history-rail'
import { CallLine, createLineOpen, kindIcon } from './chat-calls'
import { ResultLine } from './chat-results'
import { chatTranscriptActionDisabledReason } from './transcript-availability'
import { observeVisibleReply, type ReplyPaintTarget } from './model/renderer-first-reply'
import { useChatReadAloud } from '@adea-ai/app-ui/lib/read-aloud'

export type ChatUserDetails = Readonly<{
  /** Who wrote it, when not the reader: named above it and drawn apart from the reader's own. */
  author?: string
  content?: () => JSX.Element
}>

export type ChatTranscriptProps = Readonly<{
  events: readonly RuntimeEvent[]
  /** Canonical session and generation scope; never inferred from display content. */
  resetKey: string
  projection?: RuntimeSession['projection']
  transcript?: TranscriptAccumulator
  replyPaintTarget?: ReplyPaintTarget
  onReplyPainted?: (target: ReplyPaintTarget) => void
  /**
   * The session's lifecycle says the runtime is working. This is the only thing
   * that draws a "working" line or marks the newest prose as still arriving; no
   * event kind implies it.
   */
  running?: boolean
  /** The host knows a response is outstanding (the runtime is paused on it). */
  awaitingApproval?: boolean
  /** The CLI asks a question on its own screen, which the host shows under the transcript. */
  askedOnScreen?: boolean
  onResolveApproval?: (
    event: RuntimeEvent,
    resolution: 'approved' | 'denied'
  ) => void | Promise<void>
  onResolveQuestion?: (event: RuntimeEvent, answer: string) => void | Promise<void>
  /**
   * Answers a structured question its host marked answerable. `question` is the request's payload
   * as the event carried it, for the host to check the answers against; `event` is that event. Rejecting with a message
   * shows it under the question; only the stream's `question.resolved` settles it.
   */
  onAnswerQuestion?: (
    requestId: string,
    answers: readonly RuntimeQuestionAnswer[],
    question: RuntimeQuestionRequest,
    event: RuntimeEvent
  ) => void | Promise<void>
  /**
   * Restores the conversation to a checkpoint the host marked restorable. Absent, no checkpoint
   * offers a restore; present, only a checkpoint whose own payload says `restore.supported` does.
   * Rejecting with a message shows it under the checkpoint; resolving means the host restored.
   */
  onRestoreCheckpoint?: (checkpoint: {
    checkpointId: string
    checkpointEventId: string
  }) => void | Promise<void>
  onJumpToTerminal?: () => void
  /**
   * Forks the conversation after a finished turn (adea#399), by the turn's prompt event id.
   * Absent, turns offer no fork.
   */
  onForkFromTurn?: (turnId: string) => void
  /** Takes a finished reply, or the part of it that is selected, into the next message. */
  onQuote?: (text: string) => void
  /** There are earlier turns the host can load; absent or false draws no control. */
  hasOlder?: boolean
  loadingOlder?: boolean
  /** Load earlier turns; the scroller keeps the reader where they are while they land. */
  onLoadOlder?: () => void | Promise<void>
  /** The last attempt to load earlier turns failed; the control stays so the reader can retry. */
  historyFailed?: boolean
  readingPosition?: Readonly<{ top: number; following: boolean }>
  onReadingPositionChange?: (position: Readonly<{ top: number; following: boolean }>) => void
  /**
   * How much of the agent's work each turn shows (see `OutputDetail`). Absent, `detailed`: every
   * step on its own line. Approvals, questions, results and errors show at every detail.
   */
  detail?: OutputDetail
  /** Leave the answer out: the host shows the reply as a message of its own. */
  hideAnswer?: boolean
  /**
   * Hold a long finished reply to its first lines behind "Show more", for a narrow thread where
   * one reply would fill the view. A reply still streaming is never held.
   */
  clampProse?: boolean
  /** Leave the person's prompts out: the host shows them as messages of their own. */
  hideUser?: boolean
  /**
   * The agent this conversation is with, drawn over each reply with its time, as in every other
   * conversation of Agent view. Absent, a reply is only its words, as in a coding session.
   */
  repliesAs?: Readonly<{ name: string; avatar: () => JSX.Element }>
  /**
   * For a conversation of several people: who wrote a prompt, by its event id, and what the host
   * draws under its text, such as pictures. Absent, every prompt is the reader's own.
   */
  userDetails?: (eventId: string) => ChatUserDetails | undefined
  /**
   * The agent's own icon beside "Thinking…" while it answers; absent, the bot icon.
   */
  agentMark?: () => JSX.Element
  /**
   * Draw the turns in place, without the scrolling thread: the host already scrolls (a turn's
   * work shown under its message). History, older turns and the reading position do not apply.
   */
  inline?: boolean
}>

/** Words for a runtime event kind that stands on a line of its own. */
const KIND_TITLES: Partial<Record<RuntimeEvent['kind'], string>> = {
  'session.created': 'Session created',
  'session.starting': 'Session starting',
  'session.ready': 'Session ready',
  'session.disconnected': 'Session disconnected',
  'session.resumed': 'Session resumed',
  'session.completed': 'Session completed',
  'session.failed': 'Session failed',
  'session.cancelled': 'Session cancelled',
  'run.failed': 'Agent failed',
  'run.cancelled': 'Agent stopped',
  'run.disconnected': 'Agent disconnected',
  'capability.degraded': 'Capability degraded',
  'capability.restored': 'Capability restored',
  'turn.result': 'Turn finished',
  'turn.assistant_message': 'Assistant message',
  'turn.assistant_delta': 'Assistant message',
}

function noticeTone(kind: RuntimeEvent['kind']): 'neutral' | 'warning' | 'danger' | 'success' {
  if (kind === 'session.failed' || kind === 'run.failed') return 'danger'
  if (
    kind === 'session.cancelled' ||
    kind === 'session.disconnected' ||
    kind === 'run.cancelled' ||
    kind === 'run.disconnected' ||
    kind === 'capability.degraded'
  )
    return 'warning'
  if (kind === 'session.completed' || kind === 'capability.restored') return 'success'
  return 'neutral'
}

/**
 * A status notice's words: a payload-supplied name (already bounded and redacted) wins, then the
 * kind's title. With neither, the host's own sentence is the title, and failing that the kind in
 * words: a wire name such as `run.disconnected` is never shown. The description repeats nothing.
 */
export function noticeLines(
  item: Pick<ChatTranscriptItem, 'kind' | 'label' | 'text'>
): Readonly<{ title: string; description?: string }> {
  const named =
    item.label !== item.kind
      ? item.label
      : Object.hasOwn(KIND_TITLES, item.kind)
        ? KIND_TITLES[item.kind]
        : undefined
  const text = item.text?.trim() ? item.text : undefined
  if (named) return text && text !== named ? { title: named, description: text } : { title: named }
  return { title: text ?? lifecycleKindWords(item.kind) }
}

/** The kind's stated outcome, and nothing a payload hints at. */
function activityStatus(item: ChatTranscriptItem): 'success' | 'error' | undefined {
  if (item.state === 'completed') return 'success'
  if (item.state === 'failed') return 'error'
  return undefined
}

const STATE_WORDS: Record<NonNullable<ChatTranscriptItem['state']>, string> = {
  requested: 'requested',
  started: 'started',
  in_progress: 'progress',
  completed: 'completed',
  failed: 'failed',
  resolved: 'resolved',
  expired: 'expired',
}

function activityTitle(item: ChatTranscriptItem): string {
  if (item.label !== item.kind) return item.label
  if (item.role === 'tool') return 'Tool'
  if (item.role === 'subagent') return 'Subagent'
  return lifecycleKindWords(item.kind)
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

const PIN_SETTLE_FRAMES = 4
const READER_INPUTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

/**
 * Remembers where the first visible entry sits in the scroller. `restore` waits
 * for the scroller's own post-load restore (about two frames), then moves the
 * scroll offset by whatever the entry still drifted, unless the reader acted.
 */
function pinFirstVisibleEntry(scroller: HTMLElement): { restore: () => Promise<void> } | undefined {
  const top = scroller.getBoundingClientRect().top
  const entry = Array.from(scroller.querySelectorAll<HTMLElement>('[data-entry-id]')).find(
    (candidate) => candidate.getBoundingClientRect().bottom > top + 1
  )
  if (!entry) return undefined
  const before = entry.getBoundingClientRect().top - top
  let moved = false
  const note = () => {
    moved = true
  }
  for (const name of READER_INPUTS) scroller.addEventListener(name, note, { passive: true })
  return {
    restore: async () => {
      for (let frame = 0; frame < PIN_SETTLE_FRAMES; frame++) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      }
      for (const name of READER_INPUTS) scroller.removeEventListener(name, note)
      if (moved || !entry.isConnected) return
      const drift =
        entry.getBoundingClientRect().top - scroller.getBoundingClientRect().top - before
      if (Math.abs(drift) >= 1) scroller.scrollTop += drift
    },
  }
}

/**
 * Transcript notices for generation, history, and terminal projection. Toasts do not
 * reflow the thread or the composer. The reconnect toasts live in ChatView, beside its header action.
 * `key` names the chat pane, so two panes never replace each other's toasts.
 */
export function createChatTranscriptNoticeToasts(
  props: Pick<
    ChatTranscriptProps,
    'transcript' | 'projection' | 'onJumpToTerminal' | 'historyFailed'
  > &
    Readonly<{
      /**
       * The session is moving to a new generation on purpose (a switch stopped its agent, or it
       * was woken from sleep): the chat follows it there, so the older generation is not news
       * (adea#399, adea#394).
       */
      generationMoving?: boolean
    }>,
  key: string
): void {
  const availability = () => props.transcript?.availability
  createNoticeToast(
    () =>
      availability()?.status === 'stale_generation' && props.generationMoving !== true
        ? 'This transcript belongs to an older runtime generation.'
        : undefined,
    { key: `${key}-stale-generation`, tone: 'error', persistent: true }
  )
  createNoticeToast(
    () => (props.historyFailed ? 'Earlier messages could not be loaded. Try again.' : undefined),
    { key: `${key}-history-failed`, tone: 'warning', persistent: true }
  )
  createNoticeToast(
    () => {
      const transcript = props.transcript
      return transcript
        ? transcriptHistoryNotice(transcript.retention, transcript.availability)
        : undefined
    },
    { key: `${key}-history`, tone: 'info' }
  )
  // The terminal projection's toast carries the way to the terminal as its action.
  const fallback = createMemo(() =>
    props.projection === 'terminal_fallback'
      ? props.onJumpToTerminal
        ? 'with-jump'
        : 'plain'
      : undefined
  )
  let fallbackToast: number | undefined
  const dismissFallback = () => {
    if (fallbackToast !== undefined) toast.dismiss(fallbackToast)
    fallbackToast = undefined
  }
  createEffect(fallback, (current) => {
    dismissFallback()
    if (!current) return
    fallbackToast = toast.show({
      title: 'Structured events unavailable; showing the terminal transcript projection.',
      tone: 'info',
      persistent: true,
      ...(current === 'with-jump'
        ? {
            action: () => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => props.onJumpToTerminal?.()}
              >
                Jump to terminal
              </Button>
            ),
          }
        : {}),
    })
  })
  onCleanup(dismissFallback)
}

export function ChatTranscript(props: ChatTranscriptProps): JSX.Element {
  const [answers, setAnswers] = createSignal<Record<string, QuestionnaireAnswers>>({})
  createEffect(
    () => props.resetKey,
    () => {
      setAnswers({})
    }
  )
  // Memoized, not a plain accessor: the projection walks the whole retained
  // window (up to CHAT_EVENT_RETENTION_LIMIT events) and several readers need it.
  const eventTimes = createMemo(() => {
    void props.resetKey
    return createEventTimeIndex()
  })
  const rowProjection = createMemo(() => {
    void props.resetKey
    return createTranscriptRowProjection()
  })
  // Moves only when an event already shown got another time: an append reaches the turn it changes.
  const eventTimesRevision = createMemo((revision: number | undefined) => {
    const retimed = eventTimes().update(props.events)
    return (revision ?? 0) + (retimed ? 1 : 0)
  })
  const occurredAt = (eventId: string) => {
    void eventTimesRevision()
    return eventTimes().get(eventId)
  }
  const items = createMemo(() =>
    rowProjection().project(
      props.events,
      props.projection ? { projection: props.projection } : undefined,
      props.transcript
    )
  )
  // One naming memory per session and generation: a new one starts with the
  // scope, so a key never outlives the conversation it named.
  const identity = createMemo(() => {
    void props.resetKey
    return createChatPresentationIdentity()
  })
  // The fold keeps the last pass's turns, so a streamed delta refolds only the turn it reaches.
  const fold = createMemo(() => {
    void props.resetKey
    return createChatTurnFold()
  })
  const projection = createMemo(() => identity().present(fold().build(items())))
  // Drawn by key, not by object: each event re-projects the window into new
  // objects, but a turn, a segment and a line keep their DOM (and any selection,
  // focus or scroll anchor inside it) while only their content updates. The key
  // is the first name a thing was given, so it also outlives the eviction of the
  // event it was named after.
  const turnIds = createMemo<readonly string[]>(() => projection().turns.map((turn) => turn.key), {
    equals: sameIds,
  })
  const turnById = createMemo(() => new Map(projection().turns.map((turn) => [turn.key, turn])))

  // History asks to show one event. The request waits until this transcript
  // holds the event (a session switch loads it a moment later), then scrolls to
  // its entry and marks it; History gives up on a request nothing answers.
  let thread: HTMLDivElement | undefined
  const [threadElement, setThreadElement] = createSignal<HTMLDivElement>()
  onCleanup(registerEventRevealConsumer())
  const replyPaintCandidate = createMemo(
    () => {
      const target = props.replyPaintTarget
      const root = threadElement()
      if (!target || !root || props.hideAnswer || !props.onReplyPainted) return undefined
      const turn = projection().turns.find((item) => item.user?.id === target.userEventId)
      const text = turn?.entries.find(
        (entry) =>
          entry.type === 'text' &&
          entry.source !== 'result' &&
          entry.text.trim().length > 0 &&
          entry.eventIds.includes(target.textEventId)
      )
      const entryId = text ? projection().entryByEventId.get(target.textEventId) : undefined
      return entryId ? { target, root, entryId } : undefined
    },
    {
      equals: (previous, next) =>
        previous?.target === next?.target &&
        previous?.root === next?.root &&
        previous?.entryId === next?.entryId,
    }
  )
  createEffect(replyPaintCandidate, (candidate) => {
    if (!candidate) return
    return observeVisibleReply(candidate.root, candidate.entryId, () =>
      props.onReplyPainted?.(candidate.target)
    )
  })
  createEffect(
    () => {
      const request = eventRevealRequest()
      const entryId = request ? projection().entryByEventId.get(request.eventId) : undefined
      return request && entryId !== undefined ? { request, entryId } : undefined
    },
    (reveal) => {
      if (!reveal) return
      const { request, entryId } = reveal
      const frame = requestAnimationFrame(() => {
        const target = Array.from(
          thread?.querySelectorAll<HTMLElement>('[data-entry-id]') ?? []
        ).find((candidate) => candidate.dataset.entryId === entryId)
        if (!target) return
        settleEventReveal(request.token)
        target.scrollIntoView({ block: 'center' })
        target.setAttribute('data-revealed', '')
        setTimeout(() => target.removeAttribute('data-revealed'), 2_400)
      })
      return () => cancelAnimationFrame(frame)
    }
  )

  // The request the turn waits on. Its card is drawn inside a message that is still `aria-busy`,
  // so assistive technology would hold it back until the turn ends, which waits for the answer.
  const waitingRequest = createMemo(
    () => {
      if (props.askedOnScreen)
        return { id: 'screen', question: true, words: 'Waiting for your answer' }
      const request = projection()
        .turns.at(-1)
        ?.entries.findLast(
          (entry): entry is Extract<typeof entry, { type: 'approval' | 'question' }> =>
            (entry.type === 'approval' || entry.type === 'question') &&
            entry.item.state === 'requested' &&
            entry.outcome === undefined
        )
      if (!request) return undefined
      const { label, kind, requestContext } = request.item
      const asked = (label === kind ? requestContext : label)?.trim().slice(0, 200)
      const lead = request.type === 'approval' ? 'Approval needed' : 'Waiting for your answer'
      return {
        id: request.id,
        question: request.type === 'question',
        words: asked ? `${lead}: ${asked}` : lead,
      }
    },
    { equals: (previous, next) => previous?.id === next?.id }
  )
  // Three moments are worth speaking: a response starting, a response ending, and a request that
  // stops it until the person answers. The first two come from the session lifecycle the host
  // passed, never from prose.
  let announcedRequest: string | undefined
  let wasRunning = untrack(() => props.running === true)
  const [announcement, setAnnouncement] = createSignal('')
  createEffect(
    () => props.resetKey,
    () => {
      announcedRequest = undefined
      setAnnouncement('')
    }
  )
  createEffect(
    () => ({ running: props.running === true, request: waitingRequest() }),
    ({ running, request }) => {
      const moved = running !== wasRunning
      const live = running || wasRunning
      wasRunning = running
      if (request?.id !== announcedRequest) {
        // One left open by a run that has ended waits for nobody.
        announcedRequest = live ? request?.id : undefined
        if (request && live) return void setAnnouncement(request.words)
        if (!moved) return void setAnnouncement('')
      }
      // A run can count as waiting, not working, while its question is open.
      if (moved && (running || !request?.question))
        setAnnouncement(running ? 'Assistant is responding' : 'Response finished')
    }
  )

  const hasEntries = () => items().length > 0
  const turns = () => (
    <For each={turnIds()}>
      {(id) => {
        // One memo per turn: the presentation reuses a finished turn's
        // object while another turn streams, so this view is not notified.
        const current = createMemo(() => turnById().get(id))
        const isLast = createMemo(() => turnIds().at(-1) === id)
        return (
          <Show when={current()}>
            {(turn) => (
              <ChatTurnView
                turn={() => current() ?? turn()}
                last={isLast}
                chat={props}
                answers={answers}
                setAnswers={setAnswers}
                occurredAt={occurredAt}
              />
            )}
          </Show>
        )
      }}
    </For>
  )

  // MessageScroller keeps the reader's place by turn. A reply split across
  // history pages stays one turn, so an entry above the reader that changes
  // height inside it (a withheld placeholder becoming the restored text) moves
  // the view with nothing to re-anchor it. Pin the first visible entry by node
  // across the load and put it back once the scroller has restored its own turn;
  // a reader who scrolled meanwhile keeps wherever they went.
  const loadOlderPinned = async () => {
    const load = props.onLoadOlder
    const scroller = thread
    if (!load) return
    const pin = scroller ? pinFirstVisibleEntry(scroller) : undefined
    try {
      await load()
    } finally {
      void pin?.restore()
    }
  }

  if (props.inline)
    return (
      <div class="flex min-w-0 flex-col gap-3" data-dev-chat-stream="" data-inline="">
        {turns()}
      </div>
    )

  // The presentation keeps unchanged turns as the same object across a streamed
  // delta. Remember the rail's lines by turn object, so a delta walks only the
  // turn it changed instead of allocating candidate lines for every message in
  // the window on every token.
  type RailTurn = Readonly<{ turn: PresentedTurn; lines: readonly ChatHistoryRailItem[] }>
  let railTurns = new Map<string, RailTurn>()
  // Read only by an open tooltip: the reply preview follows the live projection
  // without putting the growing reply into a rail item's identity, which would
  // rebuild the rail's array (and reschedule its geometry pass) on every token.
  const railReplyOf = (turnKey: string): string | undefined => {
    const turn = turnById().get(turnKey)
    const reply = turn?.entries.findLast((entry) => entry.type === 'text' && entry.text)
    return reply?.type === 'text' && reply.text ? reply.text : undefined
  }
  const railItems = createMemo<readonly ChatHistoryRailItem[]>(
    () => {
      if (props.hideUser) {
        railTurns = new Map()
        return []
      }
      const nextTurns = new Map<string, RailTurn>()
      const lines: ChatHistoryRailItem[] = []
      for (const turn of projection().turns) {
        const known = railTurns.get(turn.key)
        const memo =
          known !== undefined && known.turn === turn
            ? known
            : { turn, lines: historyRailItemsForTurn(turn, known?.lines, railReplyOf) }
        nextTurns.set(turn.key, memo)
        for (const line of memo.lines) lines.push(line)
      }
      railTurns = nextTurns
      return lines
    },
    { equals: (a, b) => a.length === b.length && a.every((item, index) => item === b[index]) }
  )
  const railShown = () => railItems().length >= CHAT_HISTORY_RAIL_MIN_ITEMS

  const scroller = (
    <MessageScroller
      data-dev-chat-stream=""
      aria-label="Conversation transcript"
      resetKey={props.resetKey}
      hasOlder={props.hasOlder}
      loadingOlder={props.loadingOlder}
      onLoadOlder={props.onLoadOlder ? loadOlderPinned : undefined}
      initialReadingPosition={props.readingPosition}
      onReadingPositionChange={props.onReadingPositionChange}
      announcement={announcement()}
      ref={(element: HTMLDivElement) => {
        thread = element
        setThreadElement(element)
      }}
    >
      <Show when={hasEntries()} fallback={<ChatStart />}>
        {/* Side room so the thread never runs to the pane's edges, and room for the rail. */}
        <div
          class={cn(
            'px-4 @min-[40rem]/chat-thread:px-8',
            props.repliesAs && 'pt-5',
            railShown() && CHAT_HISTORY_RAIL_GUTTER
          )}
          data-chat-column=""
        >
          {turns()}
        </div>
      </Show>
    </MessageScroller>
  )

  return (
    // The thread and its message history rail, which stays put while the thread scrolls.
    <div class="@container/chat-thread relative flex min-h-0 flex-1 flex-col" data-chat-thread="">
      {scroller}
      <ChatHistoryRail
        items={railItems}
        scroller={threadElement}
        class="@max-[26rem]/chat-thread:hidden"
      />
    </div>
  )
}

/**
 * One turn's rail lines: its prompt (unless the host shows the person's words itself) and its
 * checkpoints, in order. Called only when the turn object changes; an unchanged line keeps its
 * object, so a streamed reply redraws only its own turn's line.
 */
function historyRailItemsForTurn(
  turn: PresentedTurn,
  previous: readonly ChatHistoryRailItem[] | undefined,
  replyOf: (turnKey: string) => string | undefined
): readonly ChatHistoryRailItem[] {
  const items: ChatHistoryRailItem[] = []
  const keep = (item: ChatHistoryRailItem) => {
    const prior = previous?.find((candidate) => candidate.key === item.key)
    items.push(
      prior &&
        prior.kind === item.kind &&
        prior.text === item.text &&
        prior.reply === item.reply &&
        prior.target.value === item.target.value
        ? prior
        : item
    )
  }
  const user = turn.user
  if (user) {
    keep({
      key: `${turn.key}:user`,
      kind: 'message',
      target: { attribute: 'data-anchor-id', value: `${turn.key}:user` },
      text: user.body ?? user.text ?? user.label,
      replyText: () => replyOf(turn.key),
    })
  }
  for (const entry of turn.entries) {
    if (entry.type !== 'result' || entry.result.type !== 'checkpoint') continue
    keep({
      key: `checkpoint:${entry.id}`,
      kind: 'checkpoint',
      target: { attribute: 'data-entry-id', value: entry.id },
      text: entry.result.name,
    })
  }
  return items
}

type TurnViewProps = {
  turn: () => PresentedTurn
  last: () => boolean
  chat: ChatTranscriptProps
  answers: () => Record<string, QuestionnaireAnswers>
  setAnswers: (value: Record<string, QuestionnaireAnswers>) => void
  occurredAt: (eventId: string) => string | undefined
}

/** What a turn's lines share: whether it is live, how long it worked, and the chat's handlers. */
type WorkContext = Readonly<{
  live: () => boolean
  durationMs: () => number | undefined
  lastEntryId: () => string | undefined
  chat: ChatTranscriptProps
  answers: () => Record<string, QuestionnaireAnswers>
  setAnswers: (value: Record<string, QuestionnaireAnswers>) => void
}>

/** Re-reads the clock each second while `active`, for a "Working for 12s" that counts. */
function useTicking(active: () => boolean): () => number {
  const [now, setNow] = createSignal(Date.now())
  createEffect(active, (running) => {
    if (!running) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  })
  return now
}

function ChatTurnView(props: TurnViewProps): JSX.Element {
  const live = () => props.last() && props.chat.running === true
  const [showTimes, setShowTimes] = createSignal(chatPreferences().showTimes)
  onCleanup(subscribeChatPreferences(() => setShowTimes(chatPreferences().showTimes)))
  const nodes = createMemo(() =>
    planTurnWork(props.turn().entries as readonly WorkEntry[], {
      detail: props.chat.detail ?? 'detailed',
      live: live(),
      ...(props.chat.hideAnswer ? { hideAnswer: true, continued: !props.last() } : {}),
    })
  )
  const span = createMemo(() => turnWorkSpan(props.turn(), props.occurredAt))
  const now = useTicking(live)
  /** When the reply began: its first entry that says so. */
  const repliedAt = createMemo(() => {
    for (const entry of props.turn().entries) {
      const at = props.occurredAt(entry.id)
      if (at) return at
    }
    return undefined
  })
  const durationMs = () => {
    const value = span()
    if (!value) return undefined
    return live() ? Math.max(0, now() - value.start) : value.end - value.start
  }
  const hasReply = () => nodes().length > 0 || live()
  const readAloud = useChatReadAloud()
  // What Copy takes from a finished reply: its prose, not the tool calls between it.
  const replyText = () =>
    props.chat.hideAnswer
      ? ''
      : props
          .turn()
          .entries.flatMap((entry) => (entry.type === 'text' && entry.text ? [entry.text] : []))
          .join('\n\n')
  // A minimal turn's fold already says how long it has worked, and what on.
  const folded = () => nodes().some((node) => node.type === 'fold')
  const context: WorkContext = {
    live,
    durationMs,
    lastEntryId: () => props.turn().entries.at(-1)?.id,
    chat: props.chat,
    answers: props.answers,
    setAnswers: props.setAnswers,
  }

  const details = createMemo(() => {
    const id = props.turn().user?.id
    return id === undefined ? undefined : props.chat.userDetails?.(id)
  })

  return (
    <>
      <Show when={!props.chat.hideUser && props.turn().user}>
        {(user) => (
          <Message
            // Somebody else's words stand on the other side, without the indent of the reader's own.
            role={details()?.author ? 'system' : 'user'}
            label={details()?.author ?? 'You'}
            anchorId={`${props.turn().key}:user`}
            data-entry-id={user().id}
            data-event-id={user().id}
            class={details()?.author ? 'items-start' : undefined}
          >
            <Show when={details()?.author}>
              {(author) => (
                <span class="px-1 text-xs text-muted-foreground" data-chat-message-author>
                  {author()}
                </span>
              )}
            </Show>
            <Bubble tone={details()?.author ? 'neutral' : 'user'}>
              {user().body ?? user().text ?? user().label}
            </Bubble>
            {details()?.content?.()}
            <Show
              when={
                (showTimes() || props.chat.repliesAs) && messageTimeLabel(user().event?.occurredAt)
              }
            >
              {(time) => (
                <time
                  class="px-1 text-xs text-muted-foreground tabular-nums"
                  datetime={user().event?.occurredAt}
                  title={messageDateTimeLabel(user().event?.occurredAt)}
                  data-chat-message-time
                >
                  {time()}
                </time>
              )}
            </Show>
            <Show when={user().bodyTruncated}>
              <TruncationNote />
            </Show>
          </Message>
        )}
      </Show>
      <Show when={hasReply()}>
        <Message
          role="assistant"
          label={props.chat.repliesAs?.name ?? 'Assistant'}
          anchorId={`${props.turn().key}:reply`}
          streaming={live()}
          data-output-detail={props.chat.detail ?? 'detailed'}
        >
          <Show when={props.chat.repliesAs} keyed>
            {(agent) => (
              <MessageHeader
                avatar={agent.avatar()}
                time={
                  <time datetime={repliedAt()} title={messageDateTimeLabel(repliedAt())}>
                    {messageTimeLabel(repliedAt())}
                  </time>
                }
              >
                {agent.name}
              </MessageHeader>
            )}
          </Show>
          <MessageContent>
            <WorkBlocks nodes={nodes} context={context} />
            <Show when={live() && !(folded() && props.chat.awaitingApproval)}>
              <WorkingLine
                awaitingApproval={props.chat.awaitingApproval === true}
                since={folded() ? undefined : span()?.start}
                mark={props.chat.agentMark}
              />
            </Show>
          </MessageContent>
          <Show when={!live() && replyText()}>
            {(text) => (
              <MessageFooter>
                <MessageActions>
                  <MessageCopyAction text={text()} />
                  <Show when={props.chat.onQuote}>
                    {(quote) => (
                      <MessageAction
                        label="Quote"
                        onClick={(event: MouseEvent) =>
                          quote()(selectedIn(event.currentTarget as Element) ?? text())
                        }
                      >
                        <Quote />
                      </MessageAction>
                    )}
                  </Show>
                  {readAloud?.(text)}
                  <Show when={props.chat.onForkFromTurn ? props.turn().user?.id : undefined}>
                    {(turnId) => (
                      <MessageAction
                        label="Fork from here"
                        data-chat-fork-turn={turnId()}
                        onClick={() => props.chat.onForkFromTurn?.(turnId())}
                      >
                        <GitFork />
                      </MessageAction>
                    )}
                  </Show>
                </MessageActions>
              </MessageFooter>
            )}
          </Show>
        </Message>
      </Show>
    </>
  )
}

/** What is selected inside the message that `element` belongs to. */
function selectedIn(element: Element): string | undefined {
  const message = element.closest('[data-slot="message"]')
  const selection = window.getSelection()
  if (!message || !selection || selection.isCollapsed) return undefined
  if (!message.contains(selection.anchorNode) || !message.contains(selection.focusNode))
    return undefined
  return selection.toString().trim() || undefined
}

type FoldNode = Extract<WorkNode, { type: 'fold' }>

type Block =
  | Readonly<{ type: 'lines'; key: string; nodes: readonly WorkNode[] }>
  | Readonly<{ type: 'entry'; key: string; entry: PresentedStandaloneEntry }>
  | Readonly<{ type: 'fold'; key: string; fold: FoldNode }>

/**
 * Consecutive lines share one list; prose, cards and the turn's fold stand between them.
 * A list is keyed by its first line, unless one of its lines was already in a list: then it keeps
 * that list's key (`previous`, line key to list key), so evicting a turn's oldest line does not
 * rebuild the lines after it, with their open state, focus and selection.
 */
function blocksOf(
  nodes: readonly WorkNode[],
  previous: ReadonlyMap<string, string> = new Map()
): readonly Block[] {
  const blocks: Block[] = []
  const used = new Set<string>()
  let lines: WorkNode[] | undefined
  for (const node of nodes) {
    if (node.type === 'fold') {
      lines = undefined
      blocks.push({ type: 'fold', key: node.key, fold: node })
    } else if (node.type === 'entry') {
      lines = undefined
      blocks.push({ type: 'entry', key: node.key, entry: node.entry as PresentedStandaloneEntry })
    } else if (lines) lines.push(node)
    else {
      lines = [node]
      blocks.push({ type: 'lines', key: node.key, nodes: lines })
    }
  }
  // Every key is settled once the lists are whole: a list takes the first earlier list key any of
  // its lines carries that no list before it took.
  for (const block of blocks) if (block.type !== 'lines') used.add(block.key)
  for (const [index, block] of blocks.entries()) {
    if (block.type !== 'lines') continue
    const kept = block.nodes
      .map((node) => previous.get(node.key))
      .find((key) => key !== undefined && !used.has(key))
    const key = kept ?? block.key
    used.add(key)
    if (key !== block.key) blocks[index] = { ...block, key }
  }
  return blocks
}

/** A turn's planned nodes, drawn by key so a line keeps its DOM (and open state) as the turn streams. */
function WorkBlocks(props: {
  nodes: () => readonly WorkNode[]
  context: WorkContext
}): JSX.Element {
  let listOf = new Map<string, string>()
  const blocks = createMemo(() => {
    const next = blocksOf(props.nodes(), listOf)
    listOf = new Map(
      next.flatMap((block) =>
        block.type === 'lines' ? block.nodes.map((node) => [node.key, block.key] as const) : []
      )
    )
    return next
  })
  const ids = createMemo<readonly string[]>(() => blocks().map((block) => block.key), {
    equals: sameIds,
  })
  const byId = createMemo(() => new Map(blocks().map((block) => [block.key, block])))
  return (
    <For each={ids()}>
      {(id) => {
        const block = createMemo(() => byId().get(id))
        const as = <T extends Block['type']>(type: T) => {
          const value = block()
          return value?.type === type ? (value as Extract<Block, { type: T }>) : undefined
        }
        return (
          <>
            <Show when={as('lines')}>
              {(lines) => (
                <Trace>
                  <WorkLines nodes={() => lines().nodes} context={props.context} />
                </Trace>
              )}
            </Show>
            <Show when={as('entry')}>
              {(entry) => (
                <EntryView
                  entry={entry().entry}
                  streaming={
                    props.context.live() && props.context.lastEntryId() === entry().entry.id
                  }
                  chat={props.context.chat}
                  answers={props.context.answers}
                  setAnswers={props.context.setAnswers}
                />
              )}
            </Show>
            <Show when={as('fold')}>
              {(fold) => <FoldLine fold={() => fold().fold} context={props.context} />}
            </Show>
          </>
        )
      }}
    </For>
  )
}

function WorkLines(props: { nodes: () => readonly WorkNode[]; context: WorkContext }): JSX.Element {
  const ids = createMemo<readonly string[]>(() => props.nodes().map((node) => node.key), {
    equals: sameIds,
  })
  const byId = createMemo(() => new Map(props.nodes().map((node) => [node.key, node])))
  return (
    <For each={ids()}>
      {(id) => {
        const node = createMemo(() => byId().get(id))
        const as = <T extends WorkNode['type']>(type: T) => {
          const value = node()
          return value?.type === type ? (value as Extract<WorkNode, { type: T }>) : undefined
        }
        return (
          <>
            <Show when={as('step')}>
              {(step) => (
                <StepLine
                  entry={() => step().entry}
                  open={step().open}
                  live={props.context.live}
                  onRestoreCheckpoint={props.context.chat.onRestoreCheckpoint}
                />
              )}
            </Show>
            <Show when={as('group')}>
              {(group) => (
                <GroupLine
                  entries={() => group().entries}
                  work={group().work}
                  active={group().active}
                  context={props.context}
                />
              )}
            </Show>
            <Show when={as('changes')}>{(changes) => <ChangesLine files={changes().files} />}</Show>
          </>
        )
      }}
    </For>
  )
}

/** One column entry on its own line, drawn by its type. */
function StepLine(props: {
  entry: () => WorkEntry
  open: boolean
  live: () => boolean
  onRestoreCheckpoint?: ChatTranscriptProps['onRestoreCheckpoint']
}): JSX.Element {
  const as = <T extends WorkEntry['type']>(type: T) => {
    const value = props.entry()
    return value.type === type ? (value as Extract<WorkEntry, { type: T }>) : undefined
  }
  return (
    <>
      <Show when={as('activity')}>
        {(activity) => (
          <ActivityLine item={() => activity().item} open={props.open} live={props.live} />
        )}
      </Show>
      <Show when={as('call')}>
        {(call) => <CallLine entry={call} live={props.live} open={props.open} />}
      </Show>
      <Show when={as('result')}>
        {(result) => (
          <ResultLine
            entry={result}
            live={props.live}
            open={props.open}
            onRestoreCheckpoint={props.onRestoreCheckpoint}
          />
        )}
      </Show>
      <Show when={as('reasoning')}>
        {(reasoning) => <ReasoningLine entry={reasoning} live={props.live} open={props.open} />}
      </Show>
      <Show when={as('method')}>{(method) => <MethodLine entry={method} live={props.live} />}</Show>
    </>
  )
}

/** A run of steps as one sentence (the shared `WorkSummary`), closed, that opens to the steps. */
function GroupLine(props: {
  entries: () => readonly WorkEntry[]
  work: readonly SummaryEntry[]
  active: boolean
  context: WorkContext
}): JSX.Element {
  const nodes = createMemo<readonly WorkNode[]>(() =>
    props.entries().map((entry) => ({ type: 'step', key: entry.key, entry, open: false }))
  )
  return (
    <WorkSummary
      entries={props.work}
      live={props.active}
      data-work-group=""
      data-entry-id={props.entries()[0]?.id}
    >
      {() => (
        <Trace size="sm">
          <WorkLines nodes={nodes} context={props.context} />
        </Trace>
      )}
    </WorkSummary>
  )
}

/**
 * A turn's work behind one line (the shared `TurnFold`): "Worked for 2m 14s · Explored 4 files, ran
 * 2 commands", or "Working for 12s · Running bun test" while it runs. It starts closed even while
 * live, because a minimal turn is the answer; open, it is the turn at `standard`.
 */
function FoldLine(props: { fold: () => FoldNode; context: WorkContext }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const state = () => (props.fold().active ? 'live' : 'complete')
  const seconds = () => {
    const ms = props.context.durationMs()
    return ms === undefined ? undefined : ms / 1000
  }
  const detail = () => {
    const latest = props.fold().active ? props.fold().latest : undefined
    return latest
      ? titleWords(latest)
      : summarizeWork(props.fold().work, { active: props.fold().active }).phrase
  }
  return (
    <TurnFold
      state={state()}
      duration={seconds()}
      open={open()}
      onOpenChange={setOpen}
      label={
        // The fold's trigger is a button, which centres a label that wraps.
        <span class="block text-start">
          {`${turnFoldLabel({ state: state(), duration: seconds() })} · ${detail()}`}
        </span>
      }
      data-turn-fold=""
    >
      <div class="flex min-w-0 flex-col gap-3 py-1">
        <WorkBlocks nodes={() => props.fold().nodes} context={props.context} />
      </div>
    </TurnFold>
  )
}

const FILE_CHANGE: Readonly<Record<ChangedFile['action'], ChangeSummaryFile['change']>> = {
  created: 'added',
  wrote: 'modified',
  edited: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
}

/** What a turn's edits changed (the shared `ChangeSummary`), opening to its files and their diffs. */
function ChangesLine(props: { files: readonly ChangedFile[] }): JSX.Element {
  const files = createMemo<readonly ChangeSummaryFile[]>(() =>
    props.files.map((file) => ({
      path: file.path,
      change: FILE_CHANGE[file.action],
      ...(file.additions !== undefined ? { additions: file.additions } : {}),
      ...(file.deletions !== undefined ? { deletions: file.deletions } : {}),
      ...(file.patch !== undefined ? { patch: file.patch } : {}),
    }))
  )
  return <ChangeSummary files={files()} data-change-summary="" />
}

function TruncationNote(props: { limit?: number; contextUnavailable?: boolean }): JSX.Element {
  return (
    <Marker
      variant="note"
      tone="warning"
      label={
        props.contextUnavailable
          ? 'Safe response context is unavailable'
          : `Showing the first ${(props.limit ?? CHAT_ASSISTANT_TEXT_LIMIT).toLocaleString('en-US')} characters`
      }
      description={
        props.contextUnavailable
          ? 'Hidden: earlier context is incomplete.'
          : 'The rest of this message is not shown.'
      }
    />
  )
}

/** The end of a live turn: the agent is busy, or it waits for the person. */
function WorkingLine(props: {
  awaitingApproval: boolean
  since?: number
  mark?: () => JSX.Element
}): JSX.Element {
  return (
    <Show
      when={props.awaitingApproval}
      fallback={<AgentProgress since={props.since} mark={props.mark} />}
    >
      <Trace>
        <TraceLine title="Waiting for a response from you" status="pending" />
      </Trace>
    </Show>
  )
}

const isTerminalStatus = (status: string) =>
  status === 'completed' || status === 'failed' || status === 'cancelled'

/**
 * What a source-reported status lets the line say. A `streaming`/`running` status
 * is the producer's last word, not a fact about now: it animates only while the
 * session is working. A turn that stopped mid-stream says it did not finish rather
 * than spinning on forever or claiming a completion nobody reported.
 */
function snapshotWords(
  status: string,
  live: boolean,
  durationMs: number | undefined
): string | undefined {
  const parts: string[] = []
  if (status === 'failed') parts.push('failed')
  else if (status === 'cancelled') parts.push('cancelled')
  else if ((status === 'streaming' || status === 'running') && !live) parts.push('not finished')
  if (isTerminalStatus(status) && durationMs !== undefined)
    parts.push(formatDuration(durationMs / 1000) ?? '')
  const words = parts.filter(Boolean).join(' · ')
  return words.length > 0 ? words : undefined
}

/** `open`: shown open until the reader closes it (the detailed view); otherwise the stream decides. */
function ReasoningLine(props: {
  entry: () => ChatTurnReasoning
  live: () => boolean
  open?: boolean
}): JSX.Element {
  const summary = () => props.entry().summary
  const streaming = () => summary().status === 'streaming' && props.live()
  const done = () => isTerminalStatus(summary().status)
  const [chosen, setChosen] = createSignal<boolean>()
  return (
    <Reasoning
      open={props.open === true ? (chosen() ?? true) : chosen()}
      onOpenChange={setChosen}
      text={summary().text.length > 0 ? summary().text : undefined}
      streaming={streaming()}
      duration={
        done() && summary().durationMs !== undefined ? summary().durationMs! / 1000 : undefined
      }
      meta={
        summary().status === 'failed' || summary().status === 'cancelled' || !streaming()
          ? snapshotWords(
              summary().status,
              props.live(),
              // The title already says "Thought for 4s"; the meta carries only the state.
              undefined
            )
          : undefined
      }
      data-entry-id={props.entry().id}
      data-event-id={props.entry().id}
      data-kind="turn.reasoning_summary"
    />
  )
}

const STEP_STATUS: Partial<Record<string, ChainOfThoughtStepStatus>> = {
  pending: 'pending',
  completed: 'complete',
}

function MethodLine(props: { entry: () => ChatTurnMethod; live: () => boolean }): JSX.Element {
  const stepIds = createMemo<readonly string[]>(
    () => props.entry().steps.map((step) => step.stepId),
    { equals: sameIds }
  )
  const stepById = createMemo(
    () => new Map(props.entry().steps.map((step) => [step.stepId, step.summary]))
  )
  const count = () => props.entry().steps.length
  return (
    <ChainOfThought
      summary={`${count().toLocaleString('en-US')} method ${count() === 1 ? 'step' : 'steps'}`}
      stepsLabel="Method steps"
      data-entry-id={props.entry().id}
      data-event-id={props.entry().id}
      data-kind="turn.method_step_summary"
    >
      <For each={stepIds()}>
        {(id) => {
          const step = () => stepById().get(id)
          return (
            <Show when={step()}>
              {(summary) => (
                <ChainOfThoughtStep
                  label={summary().title}
                  status={
                    summary().status === 'running'
                      ? props.live()
                        ? 'active'
                        : undefined
                      : STEP_STATUS[summary().status]
                  }
                  meta={snapshotWords(summary().status, props.live(), summary().durationMs)}
                >
                  <Show when={summary().text.length > 0}>
                    <TraceDetail>
                      <MessageText text={summary().text} />
                    </TraceDetail>
                  </Show>
                </ChainOfThoughtStep>
              )}
            </Show>
          )
        }}
      </For>
    </ChainOfThought>
  )
}

/** A result that fits on the line is the line's description; a longer one expands. */
const INLINE_DETAIL_LIMIT = 120

function ActivityLine(props: {
  item: () => ChatTranscriptItem | undefined
  open?: boolean
  live: () => boolean
}): JSX.Element {
  const line = createLineOpen(() => props.open === true)
  return (
    <Show when={props.item()}>
      {(item) => {
        const inline = () => {
          const text = item().text
          return text !== undefined && text.length <= INLINE_DETAIL_LIMIT ? text : undefined
        }
        // A tool or subagent row is titled and marked by its kind, as a versioned call is.
        const step = () =>
          item().role === 'tool' || item().role === 'subagent'
            ? workStep({ type: 'activity', id: item().id, item: item() }, props.live())
            : undefined
        const title = () => {
          const known = step()
          return known ? workTitle(known.facts, known.status).text : activityTitle(item())
        }
        const lineProps = () => ({
          title: title(),
          icon: step() ? kindIcon(step()!.facts) : undefined,
          description: inline(),
          status: activityStatus(item()),
          meta: item().state ? STATE_WORDS[item().state!] : undefined,
          open: line.open(),
          onOpenChange: line.set,
          'data-entry-id': item().id,
          'data-event-id': item().id,
          'data-kind': item().kind,
        })
        return (
          <Show
            when={item().output ?? (inline() === undefined ? item().text : undefined)}
            fallback={<TraceLine {...lineProps()} />}
          >
            {(text) => (
              <TraceLine {...lineProps()}>
                {() => (
                  <TraceDetail>
                    <CodeBlock
                      code={text()}
                      language="text"
                      size="sm"
                      wrap
                      maxHeight="12rem"
                      complete
                    />
                  </TraceDetail>
                )}
              </TraceLine>
            )}
          </Show>
        )
      }}
    </Show>
  )
}

function EntryView(props: {
  entry: PresentedStandaloneEntry
  streaming: boolean
  chat: ChatTranscriptProps
  answers: () => Record<string, QuestionnaireAnswers>
  setAnswers: (value: Record<string, QuestionnaireAnswers>) => void
}): JSX.Element {
  const entry = () => props.entry
  return (
    <>
      <Show when={entry().type === 'text'}>
        <TextEntry
          entry={entry() as ChatTurnText}
          streaming={props.streaming}
          clamp={props.chat.clampProse === true}
        />
      </Show>
      <Show when={entry().type === 'notice'}>
        <NoticeEntry entry={entry() as ChatTurnNotice} />
      </Show>
      <Show when={entry().type === 'approval'}>
        <ChatApproval
          item={(entry() as ChatTurnApproval).item}
          outcome={(entry() as ChatTurnApproval).outcome}
          onResolve={props.chat.onResolveApproval}
          disabledReason={chatTranscriptActionDisabledReason(
            'approval',
            props.chat.onResolveApproval
          )}
        />
      </Show>
      <Show when={entry().type === 'question'}>
        <QuestionEntry
          entry={entry() as ChatTurnQuestion}
          chat={props.chat}
          answers={props.answers}
          setAnswers={props.setAnswers}
        />
      </Show>
    </>
  )
}

function toSource(source: ChatResponseSource): Source {
  return {
    id: source.id,
    title: source.title,
    ...(source.url !== undefined ? { url: source.url } : {}),
    ...(source.snippet !== undefined ? { snippet: source.snippet } : {}),
  }
}

function TextEntry(props: {
  entry: ChatTurnText
  streaming: boolean
  clamp?: boolean
}): JSX.Element {
  const references = () => props.entry.references
  const sources = createMemo(() => references()?.sources.map(toSource) ?? [])
  // The producer's spans become markers only where the shared parser agrees the
  // spot is prose; the displayed text may then differ from `entry.text` by those
  // markers, and nothing else. A message with no references is untouched.
  const placement = createMemo(() => {
    const refs = references()
    if (!refs || refs.citations.length === 0 || sources().length === 0) return undefined
    const numberById = new Map(refs.sources.map((source, index) => [source.id, index + 1]))
    return placeCitationMarkers(
      props.entry.text,
      refs.citations.flatMap((citation) => {
        const number = numberById.get(citation.sourceId)
        return number === undefined ? [] : [{ end: citation.end, numbers: [number] }]
      }),
      sources().length
    )
  })
  const marked = () => (placement() && placement()!.placed > 0 ? placement() : undefined)
  // Count the producer's spans, not marker positions: spans that end together
  // share one marker and are all represented by it.
  const unmarked = () => {
    const refs = references()
    if (!refs) return 0
    const ends = new Set(marked()?.ends ?? [])
    const represented = refs.citations.filter((citation) => ends.has(citation.end)).length
    return refs.cited - represented
  }
  return (
    <div
      class="flex min-w-0 flex-col gap-2 rounded-md data-revealed:bg-primary-subtle"
      data-entry-id={props.entry.id}
      data-event-id={props.entry.id}
      data-source={props.entry.source}
    >
      <Clamp long={props.clamp === true && !props.streaming && isLongProse(props.entry.text)}>
        <MessageText
          text={marked()?.text ?? props.entry.text}
          streaming={props.streaming && props.entry.source === 'delta'}
          codeBlockProps={{ maxHeight: '24rem' }}
          citations={marked() ? messageCitations(sources()) : undefined}
        />
      </Clamp>
      <Show when={props.entry.truncated}>
        <TruncationNote contextUnavailable={props.entry.text.length === 0} />
      </Show>
      <Show
        when={
          props.entry.source === 'message' &&
          props.entry.text.length === 0 &&
          !props.entry.truncated
        }
      >
        <Marker variant="note" label="The runtime sent an empty message." />
      </Show>
      <Show when={props.entry.failed}>
        <Marker
          variant="note"
          tone="danger"
          label={
            props.entry.summary
              ? `The runtime reported an error for this turn: ${props.entry.summary}`
              : 'The runtime reported an error for this turn.'
          }
        />
      </Show>
      <Show when={sources().length > 0}>
        <Sources sources={sources()} />
        <Show when={unmarked() > 0}>
          <Marker
            variant="note"
            tone="neutral"
            label={`${unmarked().toLocaleString('en-US')} ${unmarked() === 1 ? 'citation is' : 'citations are'} not marked in the text.`}
            description="The text it points at changed."
          />
        </Show>
      </Show>
    </div>
  )
}

function NoticeEntry(props: { entry: ChatTurnNotice }): JSX.Element {
  const item = () => props.entry.item
  return (
    <div
      class="rounded-md data-revealed:bg-primary-subtle"
      data-entry-id={item().id}
      data-event-id={item().id}
    >
      <Marker
        variant="note"
        tone={noticeTone(item().kind)}
        label={noticeLines(item()).title}
        description={noticeLines(item()).description}
      />
    </div>
  )
}

const NO_ANSWERS: QuestionnaireAnswers = {}
const QUESTION_NOT_ANSWERABLE = "This question can't be answered here."
const QUESTION_INCOMPLETE = 'Too long to show. Answer in the terminal.'
const QUESTION_SENT = 'Answer sent. Waiting for the agent.'
/** The host refuses a text answer longer than this. */
const MAX_ANSWER_TEXT = 16_384
const ANSWER_TOO_LONG = 'Shorten your answer to 16,384 characters or fewer.'

/** The person's answers as the runtime records them: one per question, skipped when left empty. */
function runtimeAnswers(
  asked: ChatQuestions,
  value: QuestionnaireAnswers
): readonly RuntimeQuestionAnswer[] {
  return asked.items.map((question): RuntimeQuestionAnswer => {
    // Question ids are the producer's strings, so `constructor` must not read an inherited value.
    const answer = Object.hasOwn(value, question.id) ? value[question.id] : undefined
    if (question.choice) {
      const known = new Set(question.choice.options.map((option) => option.id))
      const optionIds = (answer?.optionIds ?? []).filter((id) => known.has(id))
      // The person's own words: instead of the one choice, or beside the several ticked.
      const own = question.choice.allowText ? (answer?.text.trim() ?? '') : ''
      if (own) {
        const ticked = question.choice.multiple
          ? question.choice.options.filter((option) => optionIds.includes(option.id))
          : []
        const text = [...ticked.map((option) => option.label), own].join(', ')
        return { questionId: question.id, text }
      }
      return optionIds.length > 0
        ? { questionId: question.id, optionIds }
        : { questionId: question.id, skipped: true }
    }
    const text = answer?.text.trim() ?? ''
    return text ? { questionId: question.id, text } : { questionId: question.id, skipped: true }
  })
}

function QuestionEntry(props: {
  entry: ChatTurnQuestion
  chat: ChatTranscriptProps
  answers: () => Record<string, QuestionnaireAnswers>
  setAnswers: (value: Record<string, QuestionnaireAnswers>) => void
}): JSX.Element {
  const item = () => props.entry.item
  const structured = () => {
    const interaction = item().interaction
    return interaction?.phase === 'requested' ? interaction.questions : undefined
  }
  const [status, setStatus] = createSignal<QuestionnaireStatus>('open')
  const [error, setError] = createSignal<string>()
  const [sent, setSent] = createSignal(false)
  // Memoised by value: a new projection hands this entry a new item object, and a
  // rebuilt `questions` array would remount the field and lose the draft and focus.
  const prompt = createMemo(
    () =>
      item().requestContext ??
      structured()?.items[0]?.prompt ??
      (item().label !== item().kind ? item().label : 'The runtime is waiting for an answer.')
  )
  const questions = createMemo<readonly QuestionnaireQuestion[]>(
    () => {
      const asked = structured()
      if (!asked)
        return [{ id: 'answer', prompt: prompt(), allowText: true, textLabel: 'Answer question' }]
      return asked.items.map((question) => ({
        id: question.id,
        prompt: question.prompt,
        optional: !question.required,
        ...(question.choice
          ? {
              options: question.choice.options,
              multiple: question.choice.multiple,
              ...(question.choice.allowText
                ? { allowText: true, textLabel: 'Or write your own answer' }
                : {}),
            }
          : {}),
      }))
    },
    { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) }
  )
  const disabledReason = () => {
    const asked = structured()
    if (!asked)
      return (
        interactionContextDisabledReason(item()) ??
        chatTranscriptActionDisabledReason('question', props.chat.onResolveQuestion)
      )
    const interaction = item().interaction
    if (interaction?.phase !== 'requested' || !interaction.responseAvailable)
      return QUESTION_NOT_ANSWERABLE
    if (asked.incomplete) return QUESTION_INCOMPLETE
    if (sent()) return QUESTION_SENT
    return chatTranscriptActionDisabledReason('question', props.chat.onAnswerQuestion)
  }
  const requested = () => item().state === 'requested' && props.entry.outcome === undefined
  const submitText = async (value: QuestionnaireAnswers) => {
    const event = item().event
    const text = value.answer?.text.trim() ?? ''
    if (!event || text.length === 0 || disabledReason()) return
    setStatus('submitting')
    setError(undefined)
    try {
      await props.chat.onResolveQuestion?.(event, text)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The answer could not be sent.')
    } finally {
      // Only a `question.resolved` event is proof the runtime accepted the
      // answer, so the form reopens rather than claiming it was.
      setStatus('open')
    }
  }
  const submitStructured = async (asked: ChatQuestions, value: QuestionnaireAnswers) => {
    const event = item().event
    const interaction = item().interaction
    if (!event || interaction?.phase !== 'requested' || status() !== 'open' || disabledReason())
      return
    const answers = runtimeAnswers(asked, value)
    if (answers.some((answer) => 'text' in answer && answer.text.length > MAX_ANSWER_TEXT)) {
      setError(ANSWER_TOO_LONG)
      return
    }
    setStatus('submitting')
    setError(undefined)
    try {
      await props.chat.onAnswerQuestion?.(
        interaction.requestId,
        answers,
        // The gate decoded this payload into the interaction the entry was drawn from.
        event.payload as RuntimeQuestionRequest,
        event
      )
      // The host has the answer; the form stays closed until the stream settles the question.
      setSent(true)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The answer could not be sent.')
    } finally {
      setStatus('open')
    }
  }
  const submit = (value: QuestionnaireAnswers) => {
    const asked = structured()
    return asked ? submitStructured(asked, value) : submitText(value)
  }
  return (
    <Show
      when={requested()}
      fallback={
        <Trace>
          <TraceLine
            title={prompt()}
            meta={
              props.entry.outcome
                ? props.entry.outcome.decision === 'expired'
                  ? STATE_WORDS.expired
                  : 'answered'
                : item().state
                  ? STATE_WORDS[item().state!]
                  : undefined
            }
            status={
              (props.entry.outcome?.decision ?? item().state) === 'expired'
                ? 'cancelled'
                : undefined
            }
            data-entry-id={item().id}
            data-event-id={item().id}
          />
        </Trace>
      }
    >
      <Questionnaire
        data-entry-id={item().id}
        data-event-id={item().id}
        questions={questions()}
        status={status()}
        // Always controlled: `undefined` would let the field keep its own text after a reset.
        answers={props.answers()[item().id] ?? NO_ANSWERS}
        onAnswersChange={(next) => props.setAnswers({ ...props.answers(), [item().id]: next })}
        onSubmit={submit}
        disabledReason={disabledReason()}
        error={error()}
        submitLabel="Submit answer"
      />
    </Show>
  )
}
