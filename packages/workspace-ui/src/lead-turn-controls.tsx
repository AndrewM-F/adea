import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { ApiModelFundingView } from '@adea-ai/api-client/model-connections'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { AgentProgress } from '@adea-ai/app-ui/components/agent-progress'
import { OCTY_FACE_SRC } from '@adea-ai/app-ui/lib/octy'
import { createNoticeToast, notifyError, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { modelDisplayName, providerName } from '@adea-ai/types/model-providers'
import { Check, CircleStop, RefreshCw, SlidersHorizontal } from '@lucide/solid'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from 'solid-js'
import { useMachineNamedEvents } from './approval-machine-name'
import { keepFocus } from './keep-focus'
import { useLeadApprovalAuthority } from './lead-approval-authority'
import { LeadApprovalDecision, type PendingLeadApproval } from './lead-approval-decision'
import {
  createLeadTurnViewController,
  emptyLeadTurnView,
  LEAD_TURN_READ_FAILED_COPY,
  leadTurnCanCancel,
  leadTurnCanStop,
  leadTurnEnded,
  leadTurnAnswerOwed,
  leadTurnFollowed,
  readLeadTurnStatus,
  leadTurnFunding,
  runningTurnFunding,
  sameFundingDisclosure,
  type LeadTurnView,
} from './lead-turn-state'
import {
  EMPTY_EARLIER_TURN_EVENTS,
  formatTimeLeft,
  fundingProjectionNow,
  leadChildJobsObservedCount,
  leadTurnAllowanceChip,
  parseTimestampMs,
  payerDeadlines,
  preparationDeadlineMs,
  projectEarlierTurnEvents,
  projectLeadTurnEvents,
  sameProjectedFunding,
} from './lead-turn-controls-projection'
import { unpreparedTurns } from './composer-submission-identity'
import { blockedFundingMessage } from './lead-model-state'
import { payerName } from './lead-payer'
import {
  LEAD_TURN_NEW_ADMISSION_COPY,
  LEAD_TURN_SETTLE_MS,
  LEAD_TURN_EXPIRED_COPY,
  LEAD_TURN_HELD_REASON,
  leadTurnPresentation,
  type LeadTurnTone,
} from './lead-turn-presentation'
import { LeadChildJobs } from './lead-child-jobs'
import { AgentAvatarMark } from './agent-avatars'
import { refreshLocalMachine } from './machine-connection'
import { machineSelection } from './machine-selection'
import { LeadTurnSpendCapToast } from './lead-turn-spend-toast'
import { leadTurnRoute, publishLeadTurnDiagnostics, sentPrepareSkip } from './lead-turn-diagnostics'
import { useLeadTurnEvents } from './lead-turn-events'
import { LEAD_TURN_UNREADABLE_COPY, LEAD_TURN_UNREADABLE_KEY } from './lead-turn-unreadable'
import {
  answerLeadTurnQuestion,
  LeadTurnTranscript,
  type LeadTurnTranscriptProps,
} from './lead-turn-transcript'
import type { OctyRuleProposal } from './octy-rules-model'
import { ProviderMark } from './provider-mark'
import { useViewActive } from './view-active'
import { visibleFollow, visibleInterval } from './visible-interval'

const toneDot: Readonly<Record<LeadTurnTone, string>> = {
  neutral: 'bg-muted-foreground',
  live: 'bg-primary',
  ok: 'bg-success',
  warn: 'bg-warning',
  bad: 'bg-destructive',
}

const authLabels = {
  api_key: 'API key',
  provider_subscription: 'Subscription',
  local_runtime: 'Local runtime',
} as const

const fundingLabels = {
  byo_api: 'your API key',
  external_subscription: 'a subscription',
  hq_managed: 'ADEA credits',
} as const

const LIVE_STATES = new Set([
  'dispatch_pending',
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
])

const STOPPING = ['Stopping…']

/** Ended without an answer: only a completed turn posts one as a message. */
const UNPOSTED_STATES = new Set(['failed', 'cancelled', 'timed_out'])

/** How long a finished turn is still read for an answer that is not posted yet. */
const ANSWER_WAIT_MS = 5 * 60_000

/** Finished, with an answer that is neither posted yet nor refused for good. */
const answerUnposted = (turn: ApiLeadTurnStatus | null | undefined) =>
  turn?.state === 'completed' &&
  Boolean(turn.dispatchId) &&
  !turn.publishedMessageId &&
  !turn.publicationRefusal

/**
 * Displays canonical observations as one compact status row, with the model and payer to review
 * only while a prepared turn waits to start. The lead model, delegated-agent model and account are
 * chosen in the composer bar. Reads never start inference or take over a native session.
 */
export function LeadTurnControls(props: {
  client: AgentHqApiClient
  workspaceId: string
  channelId: string
  audienceEpoch: number
  receipt?: ApiLeadTurnStatus | null
  /**
   * The receipt is of a turn the person just sent from this view. Its preparation starts at once,
   * so the model and payer are there to review as the composer promised; it never starts the turn.
   */
  sent?: boolean
  /**
   * The newest message a person sent in the conversation. One that is not the shown turn's may have
   * started a turn on another device: the conversation's latest turn is then read, once, and shown.
   */
  newestUserMessageId?: string
  /**
   * The message the newest agent answer here replies to. When that is the shown turn's and the turn
   * still reads as not started, it was started in another window: it is then read once.
   */
  answeredMessageId?: string
  /** When a message was sent, so a turn opened long after it does not read as just sent. */
  sentAt?: (messageId: string) => string | undefined
  onTimelineChange: () => void
  /**
   * Sends the shown turn's message again as a new message, with the composer's current model pick.
   * Offered when the turn was refused for its model before anything ran: the refused turn keeps the
   * model it was sent with, so picking a model afterwards cannot rescue it.
   */
  onSendAgain?: (messageId: string) => Promise<void>
  /** Layout classes for the card, such as its margins where it sits in a transcript. */
  class?: string
  /**
   * Reports the message of the turn shown here, and whether that turn was refused before anything
   * ran because this computer's agent host did not answer it. The transcript then shows the message
   * "Not sent", and `retry` prepares the turn again, as Try again does (row 10 of the 2026-11-27
   * Mac cert: a second send refused in 2 ms still read as sent).
   */
  onSendRefused?: (
    send: Readonly<{ messageId: string; refused: boolean; retry: () => void }>
  ) => void
  /**
   * Reports the turn shown here whenever it changes, so a follow-up typed while it runs can be
   * steered into its run instead of waiting behind it.
   */
  onTurnChange?: (turn: ApiLeadTurnStatus | null) => void
  /** The image of the agent that answers; empty when it has none, and absent, Octy's. */
  agentAvatar?: string
}) {
  const agentMark = () => (
    <AgentAvatarMark src={props.agentAvatar ?? OCTY_FACE_SRC} class="size-5" />
  )
  const [view, setView] = createSignal<LeadTurnView>(emptyLeadTurnView())
  const currentTurn = () => view().turn
  const turnState = createMemo(() => currentTurn()?.state)
  const turnDispatchId = createMemo(() => currentTurn()?.dispatchId)
  const turnMessageId = createMemo(() => currentTurn()?.messageId)
  const turnIntentId = createMemo(() => currentTurn()?.intentId)
  const waitingInput = createMemo(() => turnState() === 'awaiting_input')
  const turnEnded = createMemo(() => {
    const state = turnState()
    return state !== undefined && leadTurnEnded({ state })
  })
  const turnPreparationRef = createMemo(() => currentTurn()?.preparationRef)
  const turnPreparationExpiresAt = createMemo(() => currentTurn()?.preparationExpiresAt)
  const preparationExpiresMs = createMemo(() =>
    preparationDeadlineMs(turnPreparationRef(), turnPreparationExpiresAt())
  )
  const presentedTurn = createMemo(() => currentTurn())
  const loading = createMemo(() => view().loading)
  const busy = createMemo(() => view().busy)
  const viewNotice = createMemo(() => view().notice)
  const requiresNewAdmission = createMemo(() => view().requiresNewAdmission)
  const hostUnreachable = createMemo(() => Boolean(view().hostUnreachable))
  const providerUnreachable = createMemo(() => Boolean(view().providerUnreachable))
  const setupFailure = createMemo(() => view().setupFailure ?? null)
  const lastRefusal = createMemo(() => view().lastRefusal)
  const machineQueuedUntil = createMemo(() => view().machineQueuedUntil ?? null)
  const payerUnanswered = createMemo(() => Boolean(view().payerUnanswered))
  const payerUnread = createMemo(() => Boolean(view().payerUnread))
  const viewCursor = createMemo(() => view().cursor)
  const viewFunding = createMemo(() => view().funding)
  const publishedMessageId = createMemo(() => currentTurn()?.publishedMessageId)
  const [confirmed, setConfirmed] = createSignal(false)
  const [sendingAgain, setSendingAgain] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const readScope = () => ({
    workspaceId: props.workspaceId,
    channelId: props.channelId,
    audienceEpoch: props.audienceEpoch,
  })
  // An answer can land after this view is gone, and a group taken away takes these props with it.
  let lastScope: ReturnType<typeof readScope> | undefined
  let gone = false
  const controller = createLeadTurnViewController({
    scope: () => (gone && lastScope ? lastScope : (lastScope = readScope())),
    changed: setView,
    port: {
      latest: (scope) => props.client.getChannelLeadTurn(scope.workspaceId, scope.channelId),
      status: (scope, intentId) => props.client.getLeadTurnStatus(scope.workspaceId, intentId),
      progress: (scope, intentId, cursor) =>
        props.client.getLeadTurnProgress(scope.workspaceId, intentId, cursor),
      prepare: (scope, intentId) => props.client.prepareLeadTurn(scope.workspaceId, intentId),
      funding: runningTurnFunding((scope, binding) =>
        props.client.getModelSelectionFunding(scope.workspaceId, binding)
      ),
      start: (scope, intentId) => props.client.dispatchLeadTurn(scope.workspaceId, intentId),
      cancel: (scope, intentId) => props.client.cancelLeadTurn(scope.workspaceId, intentId),
    },
    describe: () => (gone ? {} : leadTurnRoute(props.client, props.workspaceId)),
  })
  /** The newest message already looked up, or there when the turn on show was read. */
  let looked: string | undefined
  // Turns still running, or with an answer still to post, when a newer message's turn took their
  // place here. They are read until that answer is there: only a read posts a turn's answer and only
  // this view re-reads the conversation for it, so an answer to the message before the last stayed
  // unseen until the conversation was reopened. `answerUntil` is set once one has finished.
  const replacedTurns = new Map<string, Readonly<{ workspaceId: string; answerUntil?: number }>>()
  /** Keeps following the turn on show once `next` takes its place. */
  const keepReplaced = (next: ApiLeadTurnStatus) => {
    const turn = controller.view.turn
    if (!turn || turn.intentId === next.intentId) return
    const { workspaceId } = props
    if (leadTurnFollowed(turn.state)) replacedTurns.set(turn.intentId, { workspaceId })
    else if (answerUnposted(turn) && Date.now() < answerWaitUntil)
      replacedTurns.set(turn.intentId, { workspaceId, answerUntil: answerWaitUntil })
  }
  const settleReplaced = (turn: ApiLeadTurnStatus) => {
    // Another read of it, or a change of conversation, may have settled it meanwhile.
    const replaced = replacedTurns.get(turn.intentId)
    if (!replaced || leadTurnFollowed(turn.state)) return
    const { answerUntil = Date.now() + ANSWER_WAIT_MS } = replaced
    const waiting = answerUnposted(turn)
    if (waiting && Date.now() < answerUntil)
      replacedTurns.set(turn.intentId, { ...replaced, answerUntil })
    else replacedTurns.delete(turn.intentId)
    if (!waiting || replaced.answerUntil === undefined) props.onTimelineChange()
  }
  /** The turn the shown one waits behind, while `EarlierTurnRequests` reads it: once is enough. */
  let readBelow: string | undefined
  /** That turn as it was last read. The shown one starts only once it ends, so it can be stopped. */
  const [below, setBelow] = createSignal<ApiLeadTurnStatus | null>(null)
  const [stopping, setStopping] = createSignal(false)
  const stopBelow = async () => {
    const turn = below()
    if (!turn || stopping()) return
    const { client, workspaceId } = props
    setStopping(true)
    try {
      const { leadTurn } = await client.cancelLeadTurn(workspaceId, turn.intentId)
      setBelow((shown) => (shown?.intentId === leadTurn.intentId ? leadTurn : shown))
    } catch {
      notifyError('Couldn’t stop the current reply. Try again.', {
        key: `lead-turn-stop:${workspaceId}`,
      })
    } finally {
      setStopping(false)
    }
  }
  let readingReplaced = false
  const followReplaced = async () => {
    // A machine can take longer to answer than the poll waits: reads never stack up on it.
    if (readingReplaced) return
    readingReplaced = true
    try {
      for (const [intentId, { workspaceId }] of replacedTurns) {
        if (intentId === readBelow) continue
        const read = await readLeadTurnStatus(props.client, workspaceId, intentId).catch(
          () => undefined
        )
        if (read) settleReplaced(read.leadTurn)
      }
    } finally {
      readingReplaced = false
    }
  }
  createEffect(
    () => [props.workspaceId, props.channelId, props.audienceEpoch, props.receipt ?? null] as const,
    ([, , , receipt]) => {
      // Without a receipt the view is starting over, for another conversation perhaps.
      if (receipt) keepReplaced(receipt)
      else replacedTurns.clear()
      looked = untrack(() => props.newestUserMessageId)
      controller.reset(receipt)
      setConfirmed(false)
      void controller.refresh().then(() => {
        if (props.sent && receipt) void reviewSent(receipt.intentId)
      })
    }
  )
  // Not while the shown turn is read or acted on: that answer would land on the turn it left.
  createEffect(
    () => {
      const newest = props.newestUserMessageId
      return newest && newest !== turnMessageId() && !loading() && !busy() ? newest : undefined
    },
    (newest) => {
      if (!newest || newest === looked) return
      const before = looked
      looked = newest
      const { client, workspaceId, channelId } = props
      const shown = turnIntentId()
      void client.getChannelLeadTurn(workspaceId, channelId).then(
        ({ leadTurn }) => {
          if (channelId !== props.channelId || turnIntentId() !== shown) return
          if (!leadTurn || leadTurn.intentId === shown) return
          if (busy()) {
            // Looked up again once that action settles.
            looked = before
            return
          }
          keepReplaced(leadTurn)
          controller.reset(leadTurn)
          setConfirmed(false)
          void controller.refresh()
        },
        () => {
          // Asked again after the shown turn's next read.
          if (looked === newest) looked = before
        }
      )
    }
  )
  let answerRead: string | undefined
  createEffect(
    () => {
      const state = turnState()
      return turnMessageId() === props.answeredMessageId &&
        (state === 'blocked' || state === 'prepared') &&
        !loading() &&
        !busy()
        ? turnIntentId()
        : undefined
    },
    (intentId) => {
      if (!intentId || intentId === answerRead) return
      answerRead = intentId
      void controller.refresh()
    }
  )
  createEffect(presentedTurn, (turn) => {
    props.onTurnChange?.(turn)
  })
  // A just-sent turn is prepared once, by itself. A refusal then says why, and nothing retries it:
  // Review stays there for the person to try again. A prepare that was never tried (the first read
  // failed, or another read was still running) is tried on the next settled read instead of never:
  // such a turn used to sit unprepared and read as if Adea could not prepare turns (adea#454).
  const reviewed = new Set<string>()
  // Why the sent turn was last not prepared by itself, said on the console once per reason.
  let sentSkip: string | null = null
  const reviewSent = async (intentId: string) => {
    const skip = sentPrepareSkip(view(), intentId, reviewed.has(intentId))
    if (skip) {
      if (skip !== sentSkip)
        console.info(`ADEA lead turn: sent turn not prepared ${skip}`, {
          workspaceId: props.workspaceId,
          intentId,
          shownIntentId: currentTurn()?.intentId ?? null,
          ...leadTurnRoute(props.client, props.workspaceId),
        })
      sentSkip = skip
      return
    }
    sentSkip = null
    reviewed.add(intentId)
    // Asked for again after a reload, it is this page that waits for it.
    if (unpreparedTurns.leftBehind(intentId)) unpreparedTurns.sent(intentId)
    if (await controller.prepare()) unpreparedTurns.settle(intentId)
    else reviewed.delete(intentId)
  }
  onCleanup(
    publishLeadTurnDiagnostics(props.workspaceId, () => {
      const current = view()
      return {
        channelId: props.channelId,
        sent: Boolean(props.sent),
        receiptIntentId: props.receipt?.intentId ?? null,
        intentId: current.turn?.intentId ?? null,
        state: current.turn?.state ?? null,
        reasonCode: current.turn?.reasonCode ?? null,
        dispatched: Boolean(current.turn?.dispatchId),
        loading: current.loading,
        busy: current.busy,
        notice: Boolean(current.notice),
        setupFailure: current.setupFailure ?? null,
        lastRefusal: current.lastRefusal,
        hostUnreachable: Boolean(current.hostUnreachable),
        machineQueuedUntil: current.machineQueuedUntil ?? null,
        requiresNewAdmission: current.requiresNewAdmission,
        prepareSkip: controller.prepareSkip(),
        sentSkip,
        reviewedSent: props.receipt ? reviewed.has(props.receipt.intentId) : false,
        lastPrepare: controller.lastPrepare,
        lastReadFailure: controller.lastReadFailure,
        lastStart: controller.lastStart,
        ...leadTurnRoute(props.client, props.workspaceId),
      }
    })
  )
  createEffect(
    () => {
      const turn = presentedTurn()
      if (!turn || loading() || busy()) return undefined
      const sent = props.sent && turn.intentId === props.receipt?.intentId
      // Sent from here before a reload, and still the newest message: nothing else would prepare it.
      const leftBehind =
        turn.state === 'blocked' &&
        !turn.dispatchId &&
        turn.messageId === props.newestUserMessageId &&
        unpreparedTurns.leftBehind(turn.intentId)
      return sent || leftBehind ? turn.intentId : undefined
    },
    (intentId) => {
      if (intentId) void reviewSent(intentId)
    }
  )
  const preparationCurrent = createMemo(() => {
    const expires = preparationExpiresMs()
    return expires !== undefined && expires > now()
  })
  const viewFundingExpiresAt = createMemo(() => {
    const value = viewFunding()
    return value?.state === 'ready' ? value.expiresAt : undefined
  })
  const viewFundingExpiresMs = createMemo(() => parseTimestampMs(viewFundingExpiresAt()))
  const fundingExpired = createMemo(() => {
    const expires = viewFundingExpiresMs()
    return Number.isFinite(expires) && expires <= now()
  })
  const fundingBlocked = createMemo(() => viewFunding()?.state === 'blocked')
  const fundingNow = createMemo(() =>
    fundingProjectionNow({
      turnState: turnState(),
      preparationCurrent: preparationCurrent(),
      preparationExpiresMs: preparationExpiresMs(),
      fundingExpiresMs: Number.isFinite(viewFundingExpiresMs())
        ? viewFundingExpiresMs()
        : undefined,
      fundingExpired: fundingExpired(),
      fundingBlocked: fundingBlocked(),
    })
  )
  let projectedFunding: ReturnType<typeof leadTurnFunding> = null
  const funding = createMemo(() => {
    const next = leadTurnFunding({
      workspaceId: props.workspaceId,
      turn: presentedTurn(),
      funding: viewFunding(),
      // A payer read tried again keeps saying it is missing, instead of blinking at every try.
      loading: loading() && !payerUnanswered(),
      busy: busy(),
      payerUnread: payerUnread(),
      now: fundingNow(),
    })
    if (sameProjectedFunding(projectedFunding, next)) return projectedFunding
    projectedFunding = next
    return next
  })
  const readyFunding = () => {
    const value = funding()
    return value?.state === 'ready' ? value : undefined
  }
  const readyFundingExpiresAt = createMemo(() => {
    const value = funding()
    return value?.state === 'ready' ? value.expiresAt : undefined
  })
  const deadlineInfo = createMemo(() =>
    payerDeadlines(turnPreparationExpiresAt(), readyFundingExpiresAt())
  )
  // A turn saved moments ago may still be preparing on its machine: it is re-read for a short while
  // and reads as preparing, not as blocked setup, until a refusal or that time says otherwise.
  let seenIntent: string | undefined
  const [seen, setSeen] = createSignal<{ intentId: string; at: number }>()
  createEffect(turnIntentId, (intentId) => {
    if (intentId !== undefined && intentId !== seenIntent) {
      seenIntent = intentId
      setSeen({ intentId, at: Date.now() })
    }
  })
  // A turn opened here long after its message was sent is not one saved moments ago.
  const settleUntilMs = createMemo(() => {
    if (turnState() !== 'blocked' || turnDispatchId()) return 0
    const first = seen()
    const intentId = turnIntentId()
    if (intentId === undefined || !first || first.intentId !== intentId) return 0
    const sentAt = props.sent ? NaN : parseTimestampMs(props.sentAt?.(turnMessageId() as string))
    return (Number.isFinite(sentAt) ? Math.min(sentAt, first.at) : first.at) + LEAD_TURN_SETTLE_MS
  })
  // A refusal or failure already said why the turn did not prepare: it no longer reads as preparing.
  const settling = createMemo(
    () =>
      turnState() === 'blocked' &&
      !turnDispatchId() &&
      now() < settleUntilMs() &&
      !hostUnreachable() &&
      !setupFailure() &&
      !(viewNotice() && !machineQueuedUntil())
  )
  // A finished turn whose answer is not posted yet, and not refused for good, is still followed for
  // a while: the read that posts it is what brings the answer into the chat.
  const answerPending = createMemo(() => {
    const turn = presentedTurn()
    return answerUnposted(turn) ? turn?.intentId : undefined
  })
  let answerWaitUntil = 0
  createEffect(answerPending, (pending) => {
    answerWaitUntil = pending ? Date.now() + ANSWER_WAIT_MS : 0
  })
  const presentation = createMemo(() =>
    leadTurnPresentation(
      presentedTurn(),
      preparationCurrent(),
      lastRefusal(),
      settling(),
      hostUnreachable(),
      providerUnreachable(),
      setupFailure()
    )
  )
  // The shown turn's message, and whether this computer's host refused its turn before it ran.
  const sendRefusal = createMemo(() => {
    const messageId = turnMessageId()
    if (!messageId) return null
    const refused = hostUnreachable() && turnState() === 'blocked' && !turnDispatchId()
    return `${refused ? 'refused' : 'ok'}\u0000${messageId}`
  })
  createEffect(sendRefusal, (key) => {
    if (!key) return
    const [state, messageId] = key.split('\u0000') as [string, string]
    props.onSendRefused?.({
      messageId,
      refused: state === 'refused',
      retry: () => void controller.prepare(),
    })
  })
  // The picker reads this computer as offline as soon as its host did not answer a turn, instead
  // of at its next presence read; a retry that gets an answer reads it again, back online.
  createEffect(
    hostUnreachable,
    () => {
      void refreshLocalMachine(props.client, props.workspaceId).catch(() => undefined)
    },
    { defer: true }
  )
  // The payer window closes with the turn's own preparation (or, with none, the disclosure). The
  // disclosure itself is read again shortly before it lapses, so a window that outlasts it keeps
  // its payer and the person's confirmation.
  createEffect(
    () => {
      const { endMs: end, refreshMs: reread } = deadlineInfo()
      const current = now()
      return [
        Number.isFinite(end) && end > current ? end : undefined,
        reread !== undefined && Number.isFinite(reread) ? Math.max(reread, current) : undefined,
      ] as const
    },
    ([end, reread]) => {
      const timers: ReturnType<typeof setTimeout>[] = []
      if (end !== undefined)
        timers.push(
          setTimeout(
            () => {
              setNow(Date.now())
              setConfirmed(false)
            },
            Math.min(end - Date.now(), 2_147_483_647)
          )
        )
      if (reread !== undefined && (end === undefined || reread < end))
        timers.push(
          setTimeout(
            () => {
              setNow(Date.now())
              void controller.refresh()
            },
            Math.min(Math.max(reread - Date.now(), 0), 2_147_483_647)
          )
        )
      return () => timers.forEach(clearTimeout)
    }
  )
  // A new payer disclosure needs a new confirmation. The same payer read again (only its expiry
  // moved), or the moment a refresh clears it, keeps the one given.
  let disclosure: ApiModelFundingView | null = null
  createEffect(
    () => funding(),
    (next) => {
      if (!next) return
      if (!sameFundingDisclosure(next, disclosure)) setConfirmed(false)
      disclosure = next as ApiModelFundingView
    }
  )
  let lastPublished: string | undefined
  createEffect(publishedMessageId, (published) => {
    if (!published || published === lastPublished) return
    lastPublished = published
    props.onTimelineChange()
  })
  // The lead's runtime events, for its child observations: each `subagent.observed` (a child
  // started or ended) re-reads the child jobs at once. The lead's progress does not move while it
  // waits on a child, so without these a running child waited for the next poll (adea#4, row 1d).
  const turnEventsSource = () => {
    const dispatchId = turnDispatchId()
    const messageId = turnMessageId()
    if (!dispatchId || !messageId || typeof props.client.leadTurnEvents !== 'function')
      return undefined
    return props.client.leadTurnEvents(props.workspaceId, { dispatchId, messageId })
  }
  const turnEventsDispatch = createMemo(() => {
    // The client holds no source until the machine connects, and says so to no one; the published
    // machine does. A finished turn is not re-read, so without this its work never loaded.
    void machineSelection(props.workspaceId)
    return turnEventsSource() ? (turnDispatchId() ?? undefined) : undefined
  })
  const turnEvents = useLeadTurnEvents({
    dispatchId: turnEventsDispatch,
    source: turnEventsSource,
  })
  const namedTurnEvents = useMachineNamedEvents({
    client: () => props.client,
    workspaceId: () => props.workspaceId,
    events: turnEvents.events,
  })
  const eventProjection = createMemo(() =>
    projectLeadTurnEvents(namedTurnEvents(), waitingInput(), turnEnded())
  )
  const approvals = () => eventProjection().approvals
  const transcriptEvents = () => eventProjection().transcriptEvents
  const askedKey = createMemo(() => eventProjection().askedKey)
  const subagentObserved = createMemo(() => eventProjection().subagentObserved)
  const childJobsObserved = createMemo(() =>
    leadChildJobsObservedCount(turnState(), viewCursor(), subagentObserved())
  )
  // The turn is followed only while it is on screen: a hidden window keeps no timer and a covered
  // view skips its ticks, and each catches up once when it is shown again. A window left open with
  // nobody at it goes on, more slowly: the window that follows a turn is what records its answer,
  // and what collects one from a machine that was offline.
  const active = useViewActive()
  const tick = () => {
    if (!active() || document.visibilityState === 'hidden') return
    setNow(Date.now())
    const follows =
      leadTurnFollowed(turnState()) ||
      leadTurnAnswerOwed(presentedTurn(), Date.now()) ||
      settling() ||
      Date.now() < answerWaitUntil ||
      // A payer that could not be read is read again: without it the turn has no Start.
      (turnState() === 'prepared' && !viewFunding() && preparationCurrent()) ||
      // A turn not started yet is not followed, so a failed read of it was never tried again.
      viewNotice() === LEAD_TURN_READ_FAILED_COPY ||
      // Nor was a payer its machine gave no answer about, so the turn could not be started.
      payerUnanswered() ||
      // A prepare queued for an offline machine is collected as soon as the machine answers.
      machineQueuedUntil()
    if (follows && controller.readDue()) void controller.refresh()
    void followReplaced()
  }
  // A newer turn is only prepared once the one before it has ended, so its answer is there to read.
  createEffect(
    () => turnState() === 'prepared',
    (prepared) => {
      if (!prepared) return
      readBelow = undefined
      void followReplaced()
    }
  )
  onSettled(() => visibleFollow(tick, 5_000))
  createEffect(
    active,
    () => {
      tick()
    },
    { defer: true }
  )
  onCleanup(() => {
    gone = true
    replacedTurns.clear()
    controller.dispose()
  })
  const canStart = createMemo(() => {
    const turn = presentedTurn()
    return (
      turn?.state === 'prepared' &&
      turn.availability === 'available' &&
      preparationCurrent() &&
      funding()?.state === 'ready' &&
      confirmed() &&
      !busy() &&
      !loading() &&
      !requiresNewAdmission()
    )
  })
  const start = async () => {
    const current = funding()
    if (!canStart() || current?.state !== 'ready') return
    setConfirmed(false)
    await controller.start(current as Extract<ApiModelFundingView, { state: 'ready' }>)
  }
  const reviewable = createMemo(() => {
    const turn = presentedTurn()
    const state = turn?.state
    return (
      !turn?.dispatchId &&
      !requiresNewAdmission() &&
      (state !== 'prepared' || preparationCurrent() || !setupFailure()) &&
      (state === 'blocked' || state === 'prepared')
    )
  })
  /** Nothing has tried to prepare it, or not any more, and nobody waits for it: the person may. */
  const neverPrepared = createMemo(() => {
    const turn = presentedTurn()
    return (
      turn?.state === 'blocked' &&
      !settling() &&
      !setupFailure() &&
      !viewNotice() &&
      !lastRefusal() &&
      (!turn.reasonCode || turn.reasonCode === 'ADMISSION_SERVICE_UNAVAILABLE')
    )
  })
  // Review always answers: a prepare that runs ends in the turn's state or a named failure (toasted
  // below), and one that cannot run now says why. It used to be disabled, or do nothing, while a
  // read that never answered held the view (adea#454).
  const review = async () => {
    const before = view()
    const ran = await controller.prepare()
    // Review names its outcome as a code, so a turn that still reads the same says why (adea#454).
    const code = controller.lastPrepare?.code ?? 'PREPARE_SKIPPED_NO_TURN'
    const after = view()
    if (ran) {
      if (
        after.turn?.state === 'blocked' &&
        !after.turn.dispatchId &&
        !after.setupFailure &&
        !after.notice &&
        !after.hostUnreachable
      )
        notifyInfo(`Octy didn’t prepare this turn (${code}).`, {
          key: `lead-turn-review:${props.workspaceId}`,
        })
      return
    }
    notifyInfo(
      `${
        before.busy
          ? 'Octy is already preparing this turn.'
          : before.loading
            ? 'Octy is still reading this turn. Try Review again in a moment.'
            : 'This turn can’t be prepared again. Send your message again.'
      } (${code})`,
      { key: `lead-turn-review:${props.workspaceId}` }
    )
  }
  // A failure to prepare, or to read the turn, is also a toast, so it is seen wherever the person
  // is looking, not only in the status row.
  createNoticeToast(
    () => {
      if (presentation().notice?.kind === 'spend') return null
      if (setupFailure() && turnState() === 'blocked' && !turnDispatchId())
        return presentation().notice?.text ?? null
      const notice = viewNotice()
      return notice && !machineQueuedUntil() ? notice : null
    },
    { key: `lead-turn-failure:${props.workspaceId}`, tone: 'error' }
  )
  // Every action disables itself while it runs and leaves once the turn moves on (Start, Try again,
  // Confirm payer): the card's next action takes the focus. While the turn runs the icons
  // beside it can stop the work with a second press, so the conversation the card is in is next.
  const [card, setCard] = createSignal<HTMLElement>()
  createEffect(card, (element) =>
    element
      ? keepFocus(
          element,
          () =>
            element.querySelector<HTMLElement>('[data-slot="button"]:not(:disabled)') ??
            (element.querySelector('[data-stops-work]')
              ? element.closest<HTMLElement>('[tabindex]')
              : element.querySelector<HTMLElement>('button:not(:disabled)'))
        )
      : undefined
  )
  const label = createMemo(() => (requiresNewAdmission() ? 'Blocked' : presentation().label))
  const tone = createMemo<LeadTurnTone>(() =>
    requiresNewAdmission() ? 'bad' : presentation().tone
  )
  // One line of copy per state: the controller's own notice first, then the turn's.
  const message = createMemo(() => {
    const noticeText = viewNotice()
    if (noticeText) return noticeText
    if (requiresNewAdmission()) return LEAD_TURN_NEW_ADMISSION_COPY
    // A turn queued for its offline machine says only that, never "setup unavailable".
    const notice = !machineQueuedUntil() ? presentation().notice : null
    // The spend cap says itself in its toast; the card keeps only its label.
    if (notice?.kind === 'spend') return undefined
    if (notice) return notice.text
    const fundingValue = funding()
    if (fundingValue && !readyFunding()) return blockedFundingMessage(fundingValue)
    return presentation().detail || undefined
  })
  // Answered here wherever the turn runs: one that handed no work off has no Task to answer it in.
  // These controls show the person's own turn, and its machine checks every answer.
  const questionTurn = () => {
    const turn = currentTurn()
    return turn?.state === 'awaiting_input' ? turn : undefined
  }
  const answerQuestion: NonNullable<LeadTurnTranscriptProps['onAnswerQuestion']> = (...input) =>
    answerLeadTurnQuestion(props.client, props.workspaceId, questionTurn(), ...input)
  /** The run stopped at its model provider. Its host closes its events only at its deadline. */
  const providerStopped = createMemo(() => providerUnreachable())
  const shown = createMemo(() => Boolean(presentedTurn() || viewNotice() || requiresNewAdmission()))
  const live = createMemo(() => LIVE_STATES.has(turnState() ?? ''))
  /**
   * The shown turn, while it is not on a machine: it may be a follow-up behind the chat's earlier
   * turn. This computer holds such a follow-up and says so; another machine refuses it, and Adea's
   * record then says only that it was not prepared.
   */
  const heldIntent = createMemo(() => {
    const state = turnState()
    return state === 'blocked' && !turnDispatchId() ? turnIntentId() : undefined
  })
  // The governed effects the turn waits on (#448), asked here where the person is talking to Octy.
  const authority = useLeadApprovalAuthority()
  // The events arrive ahead of the turn's own state: a new request (an approval, or a question,
  // which takes an answer only while the turn waits) reads the state at once.
  createEffect(askedKey, (asked) => {
    if (asked && live() && turnState() !== 'awaiting_input') void controller.refresh()
  })
  // So does the end of a turn: its events are over before the next poll reads that it finished.
  createEffect(
    () => turnEvents.state() === 'complete',
    (complete) => {
      if (complete && live()) void controller.refresh()
    }
  )
  // Bound to the turn on show, so a decision goes to the turn it was made in even when the person
  // has moved to another conversation before it is sent.
  const decideApproval = createMemo(() => {
    const dispatchId = turnDispatchId()
    const { client, workspaceId } = props
    return async (approval: PendingLeadApproval, decision: 'approve' | 'deny') => {
      if (!dispatchId) throw new Error('The lead turn is not dispatched.')
      await client.answerLeadApproval(workspaceId, {
        dispatchId,
        approvalId: approval.approvalId,
        effectDigest: approval.effectDigest,
        decision,
      })
      authority()?.onAnswered?.(approval.approvalId)
      void controller.refresh()
    }
  })
  const alwaysAllow = createMemo(() => {
    const allow = authority()?.alwaysAllow
    return allow
      ? (approval: PendingLeadApproval, proposal: OctyRuleProposal) =>
          allow(proposal, approval.approvalId)
      : undefined
  })
  createNoticeToast(() => live() && turnEvents.unreadable() && LEAD_TURN_UNREADABLE_COPY, {
    key: LEAD_TURN_UNREADABLE_KEY,
  })
  const cardClass = createMemo(() =>
    cn(
      '@container mt-2 flex flex-col gap-2.5 rounded-lg border border-border bg-card py-2 ps-3.5 pe-2 text-sm',
      props.class,
      { hidden: !shown() }
    )
  )
  const spendShown = createMemo(() => presentation().notice?.kind === 'spend')
  const sendAgainMessageId = createMemo(() => {
    const notice = presentation().notice
    return props.onSendAgain &&
      (notice?.kind === 'readiness' || presentation().detail === LEAD_TURN_EXPIRED_COPY) &&
      !turnDispatchId()
      ? turnMessageId()
      : undefined
  })
  const tryAgainShown = createMemo(() => (hostUnreachable() || neverPrepared()) && reviewable())
  const canStop = createMemo(() => leadTurnCanStop({ turn: presentedTurn(), busy: busy() }))
  const stopBelowShown = createMemo(() =>
    Boolean(heldIntent() && leadTurnCanStop({ turn: below(), busy: false }))
  )
  const preparedShown = createMemo(() => turnState() === 'prepared' && !requiresNewAdmission())
  const allowanceChip = createMemo(() => leadTurnAllowanceChip(presentedTurn()?.childAllowance))
  const timeLeftLabel = createMemo(() => formatTimeLeft(now(), deadlineInfo().endMs))
  const progressShown = createMemo(
    () =>
      live() &&
      turnState() !== 'awaiting_input' &&
      !providerStopped() &&
      turnEvents.events().length === 0
  )
  const progressLines = createMemo(() => (turnState() === 'cancelling' ? STOPPING : undefined))
  const workShown = createMemo(() => Boolean(turnDispatchId() && turnEvents.events().length > 0))
  const transcriptState = createMemo(() =>
    providerStopped() ? ('complete' as const) : turnEvents.state()
  )
  const showTranscriptAnswer = createMemo(
    () => providerStopped() || UNPOSTED_STATES.has(turnState() ?? '')
  )
  const childJobsIntentId = createMemo(() => (turnDispatchId() ? turnIntentId() : undefined))
  const childJobsLive = createMemo(() => leadTurnCanCancel({ turn: presentedTurn(), busy: false }))
  const heldReason = createMemo(() => presentedTurn()?.reasonCode === LEAD_TURN_HELD_REASON)
  return (
    <section ref={setCard} aria-label="Workspace lead turn" class={cardClass()}>
      <LeadTurnSpendCapToast shown={spendShown()} workspaceId={props.workspaceId} />
      {/* A phone has no room beside the state, so what happened reads in full below it. */}
      <div class="flex min-h-7 min-w-0 flex-wrap items-center gap-x-3 @md:flex-nowrap">
        <span class="flex shrink-0 items-center gap-2 text-sm font-semibold">
          <span aria-hidden="true" class="relative flex size-2">
            <Show when={tone() === 'live'}>
              <span
                class={`absolute inline-flex size-full animate-ping rounded-full opacity-40 motion-reduce:animate-none ${toneDot[tone()]}`}
              />
            </Show>
            <span class={`relative inline-flex size-2 rounded-full ${toneDot[tone()]}`} />
          </span>
          {label()}
        </span>
        <span
          role="status"
          class="order-last min-w-0 basis-full text-sm text-muted-foreground @md:order-none @md:flex-1 @md:truncate"
          title={message()}
        >
          <Show
            when={message()}
            fallback={busy() ? <Spinner size="inline" label="Sending" /> : null}
          >
            {message()}
          </Show>
        </span>
        <div class="ms-auto flex shrink-0 gap-1">
          <Show when={sendAgainMessageId()}>
            {(messageId) => (
              <Button
                variant="outline"
                size="sm"
                disabled={busy() || sendingAgain()}
                onClick={() => {
                  setSendingAgain(true)
                  void props.onSendAgain!(messageId()).finally(() => setSendingAgain(false))
                }}
              >
                <Show when={sendingAgain()}>
                  <Spinner size="inline" label={false} />
                </Show>
                Send again
              </Button>
            )}
          </Show>
          <Show when={tryAgainShown()}>
            <Button
              variant="outline"
              size="sm"
              disabled={loading() || busy()}
              onClick={() => void controller.prepare()}
            >
              Try again
            </Button>
          </Show>
          <Show when={reviewable()}>
            <ActionButton
              variant="outline"
              size="icon-sm"
              aria-label="Review model and payer"
              tooltip="Review model and payer"
              tooltipSide="top"
              onClick={() => void review()}
            >
              <SlidersHorizontal aria-hidden="true" />
            </ActionButton>
          </Show>
          <Show when={canStop()}>
            <ActionButton
              variant="outline"
              size="icon-sm"
              data-stops-work
              aria-label="Request cancellation"
              tooltip="Request cancellation"
              tooltipSide="top"
              disabled={busy()}
              onClick={() => void controller.cancel()}
            >
              <CircleStop aria-hidden="true" />
            </ActionButton>
          </Show>
          <Show when={stopBelowShown()}>
            <ActionButton
              variant="outline"
              size="icon-sm"
              data-stops-work
              aria-label="Stop the current reply"
              tooltip="Stop the current reply"
              tooltipSide="top"
              disabled={stopping()}
              onClick={() => void stopBelow()}
            >
              <CircleStop aria-hidden="true" />
            </ActionButton>
          </Show>
          <ActionButton
            variant="outline"
            size="icon-sm"
            aria-label="Refresh status"
            tooltip="Refresh status"
            tooltipSide="top"
            disabled={loading() || busy()}
            onClick={() => void controller.refresh()}
          >
            <RefreshCw aria-hidden="true" />
          </ActionButton>
        </div>
      </div>
      <Show when={readyFunding()}>
        {(value) => (
          <Show
            when={preparedShown()}
            fallback={
              <Show when={live()}>
                <div
                  aria-label="Current model and payer"
                  class="flex max-w-full min-w-0 items-center gap-2 self-start text-xs text-muted-foreground"
                  title={`Paid by ${payerName(value())}`}
                >
                  <ModelMark provider={value().provider} small />
                  <span class="truncate">{modelDisplayName(value().providerModel)}</span>
                </div>
              </Show>
            }
          >
            <div
              aria-label="Current model and payer"
              class="flex min-w-0 flex-wrap items-center gap-2.5 rounded-md bg-foreground/4 px-3 py-2.5"
              title={`${providerName(value().provider)} · paid with ${fundingLabels[value().fundingSource]} · payer ${payerName(value())}`}
            >
              <ModelMark provider={value().provider} />
              <div class="flex min-w-0 flex-1 basis-40 flex-col">
                <span class="truncate font-semibold">
                  {modelDisplayName(value().providerModel)}
                </span>
                <span class="truncate text-xs text-muted-foreground">
                  {payerName(value())} · {authLabels[value().authKind]}
                </span>
              </div>
              <div class="flex min-w-0 flex-wrap gap-1.5">
                <span class="inline-flex h-5.5 items-center rounded-full border border-border px-2 text-xs font-medium whitespace-nowrap">
                  {allowanceChip()}
                </span>
                <Show when={timeLeftLabel()}>
                  {(left) => (
                    <span class="inline-flex h-5.5 items-center rounded-full border border-border px-2 text-xs font-medium whitespace-nowrap text-muted-foreground">
                      {left()}
                    </span>
                  )}
                </Show>
              </div>
            </div>
            <div class="grid grid-cols-2 gap-2">
              <Button
                size="sm"
                variant={confirmed() ? 'secondary' : 'outline'}
                aria-pressed={confirmed() ? 'true' : 'false'}
                disabled={loading() || busy()}
                onClick={() => setConfirmed(!confirmed())}
              >
                <Show when={confirmed()}>
                  <Check aria-hidden="true" />
                </Show>
                {confirmed() ? 'Payer confirmed' : 'Confirm payer'}
              </Button>
              <Button size="sm" disabled={!canStart()} onClick={() => void start()}>
                Start
              </Button>
            </div>
          </Show>
        )}
      </Show>
      {/* The turn's work under its message, at the Agent view's output detail. The answer it
          posts is the conversation's next message, so the transcript leaves it out. Only a
          completed turn posts one: what another had written is read here. */}
      <Show when={heldIntent()}>
        {(intentId) => (
          <EarlierTurnRequests
            client={props.client}
            workspaceId={props.workspaceId}
            channelId={props.channelId}
            heldIntentId={intentId()}
            held={heldReason()}
            undecided={below()?.state === 'unknown'}
            canDecide={authority()?.canDecide === true}
            onAlwaysAllow={alwaysAllow()}
            onAnswered={(approvalId) => authority()?.onAnswered?.(approvalId)}
            onFollow={(followed) => {
              readBelow = followed
              if (!followed) setBelow(null)
            }}
            onRead={(earlier) => {
              setBelow(earlier)
              // Also one this view never showed: its answer is missing here all the same.
              if (leadTurnFollowed(earlier.state))
                replacedTurns.set(earlier.intentId, { workspaceId: props.workspaceId })
              else settleReplaced(earlier)
            }}
          />
        )}
      </Show>
      <LeadApprovalDecision
        approvals={approvals()}
        canDecide={authority()?.canDecide === true}
        onDecide={decideApproval()}
        onClosed={() => void controller.refresh()}
        onAlwaysAllow={alwaysAllow()}
      />
      {/* On its machine, with nothing to show for it yet. */}
      <Show when={progressShown()}>
        <AgentProgress mark={agentMark} lines={progressLines()} />
      </Show>
      <Show when={workShown()}>
        <div data-lead-turn-work="" class="min-w-0">
          <LeadTurnTranscript
            events={transcriptEvents()}
            state={transcriptState()}
            onAnswerQuestion={waitingInput() ? answerQuestion : undefined}
            inline
            agentMark={agentMark}
            showAnswer={showTranscriptAnswer()}
          />
        </div>
      </Show>
      <Show when={childJobsIntentId()}>
        {(intentId) => (
          <LeadChildJobs
            client={props.client}
            workspaceId={props.workspaceId}
            intentId={intentId()}
            live={childJobsLive()}
            ended={turnEnded()}
            observed={childJobsObserved()}
            onOpenSession={authority()?.openSession}
          />
        )}
      </Show>
    </section>
  )
}

/** How many of the conversation's newest turns to look at for the one a follow-up waits behind. */
const EARLIER_TURNS = 5
/** How often one left undecided is read again: it asks the person nothing, and may stay so for good. */
const UNDECIDED_READ_MS = 30_000

/**
 * What the turn a follow-up waits behind asks the person: its approvals and its questions. The
 * follow-up is the turn on show, and it starts only once that one ends, so without these a message
 * sent while Octy waited left the chat with nothing to answer and both turns stuck.
 */
function EarlierTurnRequests(props: {
  client: AgentHqApiClient
  workspaceId: string
  channelId: string
  heldIntentId: string
  /** Its machine says it waits behind another turn. */
  held: boolean
  /** The turn it waits behind was left undecided, and no stop was asked for since. */
  undecided: boolean
  canDecide: boolean
  onAlwaysAllow?: (approval: PendingLeadApproval, proposal: OctyRuleProposal) => Promise<unknown>
  onAnswered?: (approvalId: string) => void
  /** Names the turn read here from now on, or nothing once none is. */
  onFollow: (intentId: string | undefined) => void
  onRead: (turn: ApiLeadTurnStatus) => void
}) {
  const [turn, setTurn] = createSignal<ApiLeadTurnStatus | null>(null)
  const turnState = createMemo(() => turn()?.state)
  const turnDispatchId = createMemo(() => turn()?.dispatchId)
  const turnMessageId = createMemo(() => turn()?.messageId)
  const waitingInput = createMemo(() => turnState() === 'awaiting_input')
  const active = useViewActive()
  /** Whether an earlier turn is still under way; until a read says, it may be. */
  const [behind, setBehind] = createSignal(true)
  let reads = 0
  // The turn waited behind, while it goes on: the conversation's turns are listed only to find it.
  let followed: string | undefined
  let reading = false
  let readAt = 0
  const refresh = async () => {
    const read = ++reads
    reading = true
    readAt = Date.now()
    const { client, workspaceId, channelId, heldIntentId } = props
    try {
      let intentId = followed
      if (!intentId) {
        const { leadTurns } = await client.getChannelLeadTurns(workspaceId, channelId, {
          limit: EARLIER_TURNS,
        })
        intentId = leadTurns.find(
          (entry) =>
            entry.intentId !== heldIntentId && entry.dispatchId && leadTurnFollowed(entry.state)
        )?.intentId
        if (read !== reads) return
        props.onFollow(intentId)
      }
      // Adea's record can be old; whether the turn waits is its machine's to say.
      const observed = intentId
        ? (await readLeadTurnStatus(client, workspaceId, intentId)).leadTurn
        : null
      if (read !== reads) return
      if (observed) props.onRead(observed)
      followed = observed && leadTurnFollowed(observed.state) ? intentId : undefined
      setTurn(observed)
      setBehind(Boolean(intentId))
    } catch {
      // The last answer stays until the next read, which looks for the turn again.
      if (read === reads) followed = undefined
    } finally {
      if (read === reads) reading = false
    }
  }
  /** The poll waits for the read under way: a newer read would drop its answer. */
  const poll = () => {
    if (reading) return
    if (untrack(() => props.undecided) && Math.abs(Date.now() - readAt) < UNDECIDED_READ_MS) return
    void refresh()
  }
  createEffect(
    () => [props.workspaceId, props.channelId, props.heldIntentId] as const,
    () => {
      followed = undefined
      setTurn(null)
      setBehind(true)
      void refresh()
      return () => {
        reads += 1
        props.onFollow(undefined)
      }
    }
  )
  // A turn that waits behind nothing was not prepared for another reason: it is not read again.
  const follows = createMemo(() => active() && (props.held || behind()))
  createEffect(follows, (follow) => {
    if (follow) return visibleInterval(poll, 5_000)
  })
  createEffect(
    active,
    (shown) => {
      if (shown && untrack(() => props.held || behind())) poll()
    },
    { defer: true }
  )
  const source = () => {
    const dispatchId = turnDispatchId()
    const messageId = turnMessageId()
    return dispatchId && messageId
      ? props.client.leadTurnEvents(props.workspaceId, { dispatchId, messageId })
      : undefined
  }
  const turnEvents = useLeadTurnEvents({
    dispatchId: createMemo(() => (source() ? (turnDispatchId() ?? undefined) : undefined)),
    source,
  })
  const events = useMachineNamedEvents({
    client: () => props.client,
    workspaceId: () => props.workspaceId,
    events: turnEvents.events,
  })
  const eventProjection = createMemo(() =>
    waitingInput() ? projectEarlierTurnEvents(events(), true) : EMPTY_EARLIER_TURN_EVENTS
  )
  const approvals = () => eventProjection().approvals
  const questions = () => eventProjection().questions
  const decide = createMemo(() => {
    const dispatchId = turnDispatchId()
    const { client, workspaceId } = props
    return async (approval: PendingLeadApproval, decision: 'approve' | 'deny') => {
      if (!dispatchId) throw new Error('The lead turn is not dispatched.')
      await client.answerLeadApproval(workspaceId, {
        dispatchId,
        approvalId: approval.approvalId,
        effectDigest: approval.effectDigest,
        decision,
      })
      props.onAnswered?.(approval.approvalId)
      void refresh()
    }
  })
  const answerQuestion: NonNullable<LeadTurnTranscriptProps['onAnswerQuestion']> = (...input) =>
    answerLeadTurnQuestion(props.client, props.workspaceId, turn(), ...input)
  return (
    <>
      <LeadApprovalDecision
        approvals={approvals()}
        canDecide={props.canDecide}
        onDecide={decide()}
        onClosed={() => void refresh()}
        onAlwaysAllow={props.onAlwaysAllow}
      />
      <Show when={questions().length > 0}>
        <LeadTurnTranscript
          events={questions()}
          state={turnEvents.state()}
          onAnswerQuestion={answerQuestion}
          inline
        />
      </Show>
    </>
  )
}

/** The provider's company mark on a tinted tile. */
function ModelMark(props: { provider: string; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={`grid shrink-0 place-items-center bg-primary-subtle text-primary ${
        props.small ? 'size-5 rounded-md' : 'size-7 rounded-lg'
      }`}
    >
      <ProviderMark
        providerId={props.provider}
        name={providerName(props.provider)}
        class={props.small ? 'size-3' : 'size-4'}
      />
    </span>
  )
}
