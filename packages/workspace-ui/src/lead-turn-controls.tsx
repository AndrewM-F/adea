import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { ApiModelFundingView } from '@adea-ai/api-client/model-connections'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { createNoticeToast, notifyInfo } from '@adea-ai/app-ui/lib/notify'
import { cn } from '@adea-ai/app-ui/lib/utils'
import { providerName } from '@adea-ai/types/model-providers'
import { Check, CircleStop, RefreshCw, SlidersHorizontal } from '@lucide/solid'
import { slowerWhenIdle } from '@adea-ai/state/visible-interval'
import { createEffect, createMemo, createSignal, onCleanup, onSettled, Show } from 'solid-js'
import { useMachineNamedEvents } from './approval-machine-name'
import { useLeadApprovalAuthority } from './lead-approval-authority'
import {
  LeadApprovalDecision,
  openLeadApprovals,
  pendingLeadApprovals,
  type PendingLeadApproval,
} from './lead-approval-decision'
import {
  createLeadTurnViewController,
  emptyLeadTurnView,
  leadChildAllowanceChip,
  leadPreparationCurrent,
  leadTurnCanCancel,
  leadTurnEnded,
  leadTurnFollowed,
  leadTurnFunding,
  fundingRefreshAt,
  payerWindowEnd,
  runningTurnFunding,
  sameFundingDisclosure,
  type LeadTurnView,
} from './lead-turn-state'
import { blockedFundingMessage } from './lead-model-state'
import {
  LEAD_TURN_NEW_ADMISSION_COPY,
  LEAD_TURN_SETTLE_MS,
  leadTurnPresentation,
  type LeadTurnTone,
} from './lead-turn-presentation'
import { LeadChildJobs, leadChildJobsObserved } from './lead-child-jobs'
import { refreshLocalMachine } from './machine-connection'
import { LeadTurnSpendCapToast } from './lead-turn-spend-toast'
import { leadTurnRoute, publishLeadTurnDiagnostics, sentPrepareSkip } from './lead-turn-diagnostics'
import { eventsBesideApprovals, useLeadTurnEvents } from './lead-turn-events'
import { LEAD_TURN_UNREADABLE_COPY, LEAD_TURN_UNREADABLE_KEY } from './lead-turn-unreadable'
import {
  answerLeadTurnQuestion,
  LeadTurnTranscript,
  type LeadTurnTranscriptProps,
} from './lead-turn-transcript'
import type { OctyRuleProposal } from './octy-rules-model'
import { useViewActive } from './view-active'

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

/** "42m left" until the earliest of the given deadlines, or nothing once they have passed. */
function timeLeft(now: number, ...deadlines: (string | undefined)[]): string | undefined {
  const ends = deadlines.map((value) => Date.parse(value ?? '')).filter(Number.isFinite)
  if (!ends.length) return undefined
  const ms = Math.min(...ends) - now
  if (ms <= 0) return undefined
  const minutes = Math.ceil(ms / 60_000)
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m left` : `${minutes}m left`
}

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
}) {
  const [view, setView] = createSignal<LeadTurnView>(emptyLeadTurnView())
  const currentTurn = () => view().turn
  const [confirmed, setConfirmed] = createSignal(false)
  const [sendingAgain, setSendingAgain] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const controller = createLeadTurnViewController({
    scope: () => ({
      workspaceId: props.workspaceId,
      channelId: props.channelId,
      audienceEpoch: props.audienceEpoch,
    }),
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
    describe: () => leadTurnRoute(props.client, props.workspaceId),
  })
  createEffect(
    () => [props.workspaceId, props.channelId, props.audienceEpoch, props.receipt ?? null] as const,
    ([, , , receipt]) => {
      controller.reset(receipt)
      setConfirmed(false)
      void controller.refresh().then(() => {
        if (props.sent && receipt) void reviewSent(receipt.intentId)
      })
    }
  )
  createEffect(
    () => currentTurn(),
    (turn) => {
      props.onTurnChange?.(turn)
    }
  )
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
    if (!(await controller.prepare())) reviewed.delete(intentId)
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
      const turn = currentTurn()
      return props.sent &&
        props.receipt &&
        turn?.intentId === props.receipt.intentId &&
        !view().loading &&
        !view().busy
        ? turn.intentId
        : undefined
    },
    (intentId) => {
      if (intentId) void reviewSent(intentId)
    }
  )
  const funding = createMemo(() =>
    leadTurnFunding({
      workspaceId: props.workspaceId,
      turn: currentTurn(),
      funding: view().funding,
      loading: view().loading,
      busy: view().busy,
      now: now(),
    })
  )
  const readyFunding = () => {
    const value = funding()
    return value?.state === 'ready' ? value : undefined
  }
  const preparationCurrent = () => {
    return leadPreparationCurrent(currentTurn(), now())
  }
  // A turn saved moments ago may still be preparing on its machine: it is re-read for a short while
  // and reads as preparing, not as blocked setup, until a refusal or that time says otherwise.
  let seenIntent: string | undefined
  const [seen, setSeen] = createSignal<{ intentId: string; at: number }>()
  createEffect(
    () => currentTurn(),
    (turn) => {
      if (turn && turn.intentId !== seenIntent) {
        seenIntent = turn.intentId
        setSeen({ intentId: turn.intentId, at: Date.now() })
      }
    }
  )
  // A turn opened here long after its message was sent is not one saved moments ago.
  const settleUntil = () => {
    const turn = currentTurn()
    const first = seen()
    if (!turn || first?.intentId !== turn.intentId) return 0
    const sentAt = props.sent ? NaN : Date.parse(props.sentAt?.(turn.messageId) ?? '')
    return (Number.isFinite(sentAt) ? Math.min(sentAt, first.at) : first.at) + LEAD_TURN_SETTLE_MS
  }
  // A refusal or failure already said why the turn did not prepare: it no longer reads as preparing.
  const settling = () =>
    currentTurn()?.state === 'blocked' &&
    !currentTurn()?.dispatchId &&
    now() < settleUntil() &&
    !view().hostUnreachable &&
    !view().setupFailure &&
    !(view().notice && !view().machineQueuedUntil)
  const presentation = createMemo(() =>
    leadTurnPresentation(
      currentTurn(),
      preparationCurrent(),
      view().lastRefusal,
      settling(),
      view().hostUnreachable,
      view().providerUnreachable,
      view().setupFailure ?? null
    )
  )
  // The shown turn's message, and whether this computer's host refused its turn before it ran.
  const sendRefusal = createMemo(() => {
    const turn = currentTurn()
    if (!turn?.messageId) return null
    const refused = Boolean(view().hostUnreachable) && turn.state === 'blocked' && !turn.dispatchId
    return `${refused ? 'refused' : 'ok'}\u0000${turn.messageId}`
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
    () => Boolean(view().hostUnreachable),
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
      const disclosure = readyFunding()
      const end = Date.parse(payerWindowEnd(currentTurn(), disclosure) ?? '')
      const reread = fundingRefreshAt(currentTurn(), disclosure)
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
  createEffect(
    () => currentTurn()?.publishedMessageId,
    (published) => {
      if (!published || published === lastPublished) return
      lastPublished = published
      props.onTimelineChange()
    }
  )
  // The lead's runtime events, for its child observations: each `subagent.observed` (a child
  // started or ended) re-reads the child jobs at once. The lead's progress does not move while it
  // waits on a child, so without these a running child waited for the next poll (adea#4, row 1d).
  const turnEventsSource = () => {
    const turn = currentTurn()
    if (!turn?.dispatchId || !turn.messageId || typeof props.client.leadTurnEvents !== 'function')
      return undefined
    return props.client.leadTurnEvents(props.workspaceId, {
      dispatchId: turn.dispatchId,
      messageId: turn.messageId,
    })
  }
  const turnEventsDispatch = createMemo(() =>
    turnEventsSource() ? (currentTurn()?.dispatchId ?? undefined) : undefined
  )
  const turnEvents = useLeadTurnEvents({
    dispatchId: turnEventsDispatch,
    source: turnEventsSource,
  })
  const namedTurnEvents = useMachineNamedEvents({
    client: () => props.client,
    workspaceId: () => props.workspaceId,
    events: turnEvents.events,
  })
  // The turn is followed only while it is on screen: a hidden view or window
  // skips its ticks and catches up once when it is shown again.
  const active = useViewActive()
  const tick = () => {
    if (!active() || document.visibilityState === 'hidden') return
    setNow(Date.now())
    if (
      leadTurnFollowed(currentTurn()?.state) ||
      settling() ||
      // A prepare queued for an offline machine is collected as soon as the machine answers.
      view().machineQueuedUntil
    )
      void controller.refresh()
  }
  onSettled(() => {
    const timer = setInterval(slowerWhenIdle(tick), 5_000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  })
  createEffect(
    active,
    () => {
      tick()
    },
    { defer: true }
  )
  onCleanup(controller.dispose)
  const canStart = () =>
    currentTurn()?.state === 'prepared' &&
    currentTurn()?.availability === 'available' &&
    preparationCurrent() &&
    funding()?.state === 'ready' &&
    confirmed() &&
    !view().busy &&
    !view().loading &&
    !view().requiresNewAdmission
  const start = async () => {
    const current = funding()
    if (!canStart() || current?.state !== 'ready') return
    setConfirmed(false)
    await controller.start(current as Extract<ApiModelFundingView, { state: 'ready' }>)
  }
  const reviewable = () =>
    !currentTurn()?.dispatchId &&
    !view().requiresNewAdmission &&
    (currentTurn()?.state !== 'prepared' || preparationCurrent()) &&
    (currentTurn()?.state === 'blocked' || currentTurn()?.state === 'prepared')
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
      const current = view()
      if (presentation().notice?.kind === 'spend') return null
      if (current.setupFailure && current.turn?.state === 'blocked' && !current.turn.dispatchId)
        return presentation().notice?.text ?? null
      return current.notice && !current.machineQueuedUntil ? current.notice : null
    },
    { key: `lead-turn-failure:${props.workspaceId}`, tone: 'error' }
  )
  const label = () => (view().requiresNewAdmission ? 'Blocked' : presentation().label)
  const tone = (): LeadTurnTone => (view().requiresNewAdmission ? 'bad' : presentation().tone)
  // One line of copy per state: the controller's own notice first, then the turn's.
  const message = () => {
    if (view().notice) return view().notice ?? undefined
    if (view().requiresNewAdmission) return LEAD_TURN_NEW_ADMISSION_COPY
    // A turn queued for its offline machine says only that, never "setup unavailable".
    const notice = !view().machineQueuedUntil ? presentation().notice : null
    // The spend cap says itself in its toast; the card keeps only its label.
    if (notice?.kind === 'spend') return undefined
    if (notice) return notice.text
    if (funding() && !readyFunding()) return blockedFundingMessage(funding())
    return presentation().detail || undefined
  }
  const localQuestionTurn = () => {
    const turn = currentTurn()
    return turn?.state === 'awaiting_input' && props.client.hasLocalAgent(props.workspaceId)
      ? turn
      : undefined
  }
  const answerLocalQuestion: NonNullable<LeadTurnTranscriptProps['onAnswerQuestion']> = (
    ...input
  ) => answerLeadTurnQuestion(props.client, props.workspaceId, localQuestionTurn(), ...input)
  const shown = () => Boolean(currentTurn() || view().notice || view().requiresNewAdmission)
  const live = () => LIVE_STATES.has(currentTurn()?.state ?? '')
  // The governed effects the turn waits on (#448), asked here where the person is talking to Octy.
  const authority = useLeadApprovalAuthority()
  const approvals = createMemo(() => openLeadApprovals(currentTurn()?.state, namedTurnEvents()))
  // The events arrive ahead of the turn's own state: a new request reads the state at once.
  createEffect(
    () => pendingLeadApprovals(turnEvents.events()).at(-1)?.approvalId,
    (asked) => {
      if (asked && live() && currentTurn()?.state !== 'awaiting_input') void controller.refresh()
    }
  )
  const transcriptEvents = createMemo(() =>
    eventsBesideApprovals(
      namedTurnEvents(),
      approvals(),
      currentTurn()?.state === 'awaiting_input',
      leadTurnEnded(currentTurn())
    )
  )
  const decideApproval = async (approval: PendingLeadApproval, decision: 'approve' | 'deny') => {
    const dispatchId = currentTurn()?.dispatchId
    if (!dispatchId) throw new Error('The lead turn is not dispatched.')
    await props.client.answerLeadApproval(props.workspaceId, {
      dispatchId,
      approvalId: approval.approvalId,
      effectDigest: approval.effectDigest,
      decision,
    })
    void controller.refresh()
  }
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
  return (
    <section
      aria-label="Workspace lead turn"
      class={cn(
        '@container mt-2 flex flex-col gap-2.5 rounded-lg border border-border bg-card py-2 ps-3.5 pe-2 text-sm',
        props.class,
        { hidden: !shown() }
      )}
    >
      <LeadTurnSpendCapToast
        shown={presentation().notice?.kind === 'spend'}
        workspaceId={props.workspaceId}
      />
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
            fallback={view().busy ? <Spinner size="inline" label="Sending" /> : null}
          >
            {message()}
          </Show>
        </span>
        <div class="ms-auto flex shrink-0 gap-1">
          <Show
            when={
              props.onSendAgain &&
              presentation().notice?.kind === 'readiness' &&
              !currentTurn()?.dispatchId
                ? currentTurn()?.messageId
                : undefined
            }
          >
            {(messageId) => (
              <Button
                variant="outline"
                size="sm"
                disabled={view().busy || sendingAgain()}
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
          <Show when={view().hostUnreachable && reviewable()}>
            <Button
              variant="outline"
              size="sm"
              disabled={view().loading || view().busy}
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
          <Show when={leadTurnCanCancel(view())}>
            <ActionButton
              variant="outline"
              size="icon-sm"
              aria-label="Request cancellation"
              tooltip="Request cancellation"
              tooltipSide="top"
              disabled={view().busy}
              onClick={() => void controller.cancel()}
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
            disabled={view().loading || view().busy}
            onClick={() => void controller.refresh()}
          >
            <RefreshCw aria-hidden="true" />
          </ActionButton>
        </div>
      </div>
      <Show when={readyFunding()}>
        {(value) => (
          <Show
            when={currentTurn()?.state === 'prepared' && !view().requiresNewAdmission}
            fallback={
              <Show when={live()}>
                <div
                  aria-label="Current model and payer"
                  class="flex max-w-full min-w-0 items-center gap-2 self-start text-xs text-muted-foreground"
                  title={`Paid by ${value().fundingOwner.displayName}`}
                >
                  <ModelMark provider={value().provider} small />
                  <span class="truncate">{value().providerModel}</span>
                </div>
              </Show>
            }
          >
            <div
              aria-label="Current model and payer"
              class="flex min-w-0 flex-wrap items-center gap-2.5 rounded-md bg-foreground/4 px-3 py-2.5"
              title={`${providerName(value().provider)} · account ${value().accountRef} · paid with ${fundingLabels[value().fundingSource]} · payer ${value().fundingOwner.displayName} (${value().fundingOwner.ownerRef})`}
            >
              <ModelMark provider={value().provider} />
              <div class="flex min-w-0 flex-1 basis-40 flex-col">
                <span class="truncate font-semibold">{value().providerModel}</span>
                <span class="truncate text-xs text-muted-foreground">
                  {value().fundingOwner.displayName} · {authLabels[value().authKind]}
                </span>
              </div>
              <div class="flex min-w-0 flex-wrap gap-1.5">
                <span class="inline-flex h-5.5 items-center rounded-full border border-border px-2 text-xs font-medium whitespace-nowrap">
                  {leadChildAllowanceChip(currentTurn()?.childAllowance)}
                </span>
                <Show when={timeLeft(now(), payerWindowEnd(currentTurn(), value()))}>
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
                disabled={view().loading || view().busy}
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
          posts is the conversation's next message, so the transcript leaves it out. */}
      <LeadApprovalDecision
        approvals={approvals()}
        canDecide={authority()?.canDecide === true}
        onDecide={decideApproval}
        onClosed={() => void controller.refresh()}
        onAlwaysAllow={alwaysAllow()}
      />
      <Show when={currentTurn()?.dispatchId && turnEvents.events().length > 0}>
        <div data-lead-turn-work="" class="min-w-0">
          <LeadTurnTranscript
            events={transcriptEvents()}
            state={turnEvents.state()}
            onAnswerQuestion={localQuestionTurn() ? answerLocalQuestion : undefined}
            inline
          />
        </div>
      </Show>
      <Show when={currentTurn()?.dispatchId ? currentTurn()?.intentId : undefined}>
        {(intentId) => (
          <LeadChildJobs
            client={props.client}
            workspaceId={props.workspaceId}
            intentId={intentId()}
            live={leadTurnCanCancel({ turn: currentTurn(), busy: false })}
            ended={leadTurnEnded(currentTurn())}
            observed={leadChildJobsObserved(
              currentTurn()?.state,
              view().cursor,
              turnEvents.events()
            )}
          />
        )}
      </Show>
    </section>
  )
}

/** The provider's initial on a tinted tile, standing in for its logo. */
function ModelMark(props: { provider: string; small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      class={`grid shrink-0 place-items-center bg-primary-subtle font-bold text-primary ${
        props.small ? 'size-5 rounded-md text-2xs' : 'size-7 rounded-lg text-xs'
      }`}
    >
      {providerName(props.provider).charAt(0).toUpperCase()}
    </span>
  )
}
