import {
  MachineNotConnectedError,
  type AgentHqApiClient,
  type ApiLeadTurnStatus,
} from '@adea-ai/api-client'
import type { LeadQuestionAnswerErrorCode } from '@adea-ai/api-client/relay-lead'
import type { RuntimeQuestionAnswer, RuntimeQuestionRequest } from '@adea-ai/types/dev-runtime'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { PanelRightClose } from 'lucide-solid'
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js'

import {
  ApprovalPending,
  ApprovalRequests,
  SpendAlertBanner,
  type ApprovalRequest,
} from './approval-requests'
import type { CortanaProposalView } from './cortana-add-on'
import type { SpendAlertNotice } from './platform'
import { CortanaMemoryProposals } from './cortana-memory-proposals'
import { LeadApprovalDecision, pendingLeadApprovals } from './lead-approval-decision'
import { LeadChildJobs } from './lead-child-jobs'
import { MachinePicker } from './machine-picker'
import { chooseMachine, machineSelection } from './machine-selection'
import { useLeadTurnEvents } from './lead-turn-events'
import { LeadTurnTranscript } from './lead-turn-transcript'
import { leadTurnCanCancel } from './lead-turn-state'
import type { RelayAccessState } from './relay-access'

export type AgentThreadsPort = Pick<
  AgentHqApiClient,
  | 'getChannelLeadTurns'
  | 'getLeadTurnChildren'
  | 'cancelLeadTurnChild'
  | 'leadTurnEvents'
  | 'answerLeadQuestion'
  | 'answerLeadApproval'
>

const QUESTION_ANSWER_ERRORS: Partial<Record<LeadQuestionAnswerErrorCode, string>> = {
  PI_QUESTION_NOT_PENDING: 'This question was already answered or closed.',
  PI_LEAD_DEADLINE_EXPIRED: 'This turn ran out of time before it could take your answer.',
  PI_LEAD_COMMAND_CONFLICT: 'This question already has a different answer.',
  PI_QUESTION_ANSWER_INVALID: 'Check your answer and try again.',
}

/**
 * A failed answer in plain words. The relay client's refusal is matched by name, not class, so
 * Agent view's static graph stays clear of it (the relay lead client loads with the machine).
 */
function questionAnswerErrorMessage(error: unknown): string {
  if (error instanceof MachineNotConnectedError) return 'Connect your main machine to answer.'
  if (error instanceof Error && error.name === 'LeadQuestionAnswerError') {
    const message = QUESTION_ANSWER_ERRORS[(error as { code?: unknown }).code as never]
    if (message) return message
  }
  return 'Your answer could not be sent. Try again.'
}

/**
 * `stale` marks a list kept from an earlier read of the same conversation after a later read
 * failed: the last-known threads stay on screen (and keep their actions) while the panel
 * reconnects, instead of vanishing behind an error on every dropped poll.
 */
type ThreadsRead =
  | Readonly<{ state: 'loading' }>
  | Readonly<{ state: 'ready'; turns: readonly ApiLeadTurnStatus[]; stale?: true }>
  | Readonly<{ state: 'unavailable' }>

/** Below this width Threads overlays the conversation (the shell's overlay breakpoint). */
const THREADS_OVERLAY_QUERY = '(max-width: 48rem)'
const overlaid = () => {
  try {
    return window.matchMedia(THREADS_OVERLAY_QUERY).matches
  } catch {
    return false
  }
}

const turnStateLabel = (turn: ApiLeadTurnStatus) => turn.state.replaceAll('_', ' ')
/** The read lists the channel's recent turns; older ones beyond it stay in the transcript. */
const RECENT_TURNS = 20

/**
 * Agent view's right sidebar: every session the durable agent runs for the
 * open conversation, the way a project lists its threads. The conversation's
 * newest lead turn is the main thread; each child job it started is a thread
 * under it with its own state and cancel. Earlier turns follow, newest first.
 * A thread's session opens in Dev, where it shows as a terminal or a chat.
 */
export function AgentThreads(props: {
  client: AgentThreadsPort
  workspaceId: string | undefined
  channelId: string | null
  onOpenSession?: (runtimeSessionId: string) => void
  /** Device and member requests the main machine decides on; they sit above every thread. */
  approvals?: Readonly<{
    requests: readonly ApprovalRequest[]
    onApprove: (requestId: string) => Promise<unknown>
    onDeny: (requestId: string) => Promise<unknown>
  }>
  /** Whether the viewer owns the workspace, so decides a lead's governed effects; others read them. */
  isOwner?: boolean
  /** Memories agents proposed for Cortana; given only while the Cortana add-on is active. */
  memoryProposals?: Readonly<{
    proposals: readonly CortanaProposalView[]
    onDecide: (view: CortanaProposalView, decision: 'approved' | 'rejected') => Promise<unknown>
    onReconcile: (view: CortanaProposalView) => Promise<unknown>
  }>
  /** This machine's Pi host reporting spend at the alert line; desktop only. */
  spendAlert?: Readonly<{ notice: SpendAlertNotice | undefined; onDismiss: () => void }>
  /** This browser's access to the workspace's history, while the main machine has not approved it. */
  access?: Readonly<{ state: RelayAccessState | undefined; onReview?: () => void }>
  onClose: () => void
}) {
  const [read, setRead] = createSignal<ThreadsRead>({ state: 'loading' })
  let epoch = 0
  // A failed read keeps the last list this conversation showed, marked stale; with nothing
  // shown yet it says the threads are unavailable.
  const failed = () => {
    const previous = read()
    setRead(
      previous.state === 'ready'
        ? { state: 'ready', turns: previous.turns, stale: true }
        : { state: 'unavailable' }
    )
  }
  const refresh = async () => {
    const current = ++epoch
    const workspaceId = props.workspaceId
    const channelId = props.channelId
    if (!workspaceId || !channelId) return
    try {
      const response = await props.client.getChannelLeadTurns(workspaceId, channelId, {
        limit: RECENT_TURNS,
      })
      if (current !== epoch) return
      // A read without the list is unreadable, not empty: never let it reach the render.
      if (Array.isArray(response.leadTurns)) setRead({ state: 'ready', turns: response.leadTurns })
      else failed()
    } catch {
      if (current === epoch) failed()
    }
  }
  const stale = () => {
    const value = read()
    return value.state === 'ready' && value.stale === true
  }
  createEffect(() => {
    void props.workspaceId
    void props.channelId
    setRead({ state: 'loading' })
    void refresh()
  })
  const turns = () => {
    const value = read()
    return value.state === 'ready' ? value.turns : []
  }
  const turn = () => turns()[0] ?? null
  const openInDev = (sessionId: string) => (
    <Button size="sm" variant="outline" onClick={() => props.onOpenSession?.(sessionId)}>
      Open in Dev
    </Button>
  )
  const live = () => leadTurnCanCancel({ turn: turn(), busy: false })
  // The lead turn's live progress, read from the main machine once the turn is dispatched.
  const progressSource = () => {
    const current = turn()
    if (!props.workspaceId || !current?.dispatchId || !current.messageId) return undefined
    return props.client.leadTurnEvents(props.workspaceId, {
      dispatchId: current.dispatchId,
      messageId: current.messageId,
    })
  }
  // A memo, so a refresh that re-reads the same turn keeps the stream it has; a machine that
  // connects after the dispatch is picked up on the next refresh.
  const progressDispatch = createMemo(() =>
    progressSource() ? (turn()?.dispatchId ?? undefined) : undefined
  )
  const progress = useLeadTurnEvents({ dispatchId: progressDispatch, source: progressSource })
  // Answers go to the same turn the progress is read from; its question.resolved settles them.
  const answerQuestion = async (
    requestId: string,
    answers: readonly RuntimeQuestionAnswer[],
    question: RuntimeQuestionRequest
  ) => {
    const current = turn()
    try {
      if (!props.workspaceId || !current?.dispatchId || !current.messageId)
        throw new Error('The lead turn is not dispatched.')
      await props.client.answerLeadQuestion(props.workspaceId, {
        dispatchId: current.dispatchId,
        messageId: current.messageId,
        requestId,
        answers,
        question,
      })
    } catch (error) {
      throw new Error(questionAnswerErrorMessage(error), { cause: error })
    }
  }
  // A turn that is running is read every 5 seconds. An idle panel is read every 15, so a turn
  // started from the composer (which this panel is not told about) still shows up on its own.
  createEffect(() => {
    const timer = setInterval(() => void refresh(), live() ? 5_000 : 15_000)
    onCleanup(() => clearInterval(timer))
  })
  // Back online, read at once rather than waiting out the poll.
  const reconnect = () => void refresh()
  onMount(() => {
    window.addEventListener('online', reconnect)
    onCleanup(() => window.removeEventListener('online', reconnect))
  })
  // Over the conversation (narrow windows) Threads takes focus when it opens and Escape
  // closes it; the shell returns focus to the toggle. Beside the conversation it stays put.
  let panel: HTMLElement | undefined
  onMount(() => {
    if (overlaid()) panel?.focus()
  })
  const closeOnEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || !overlaid()) return
    event.preventDefault()
    props.onClose()
  }
  onCleanup(() => {
    epoch += 1
  })
  return (
    <aside
      ref={(element) => (panel = element)}
      class="workspace-threads"
      aria-label="Threads"
      tabIndex={-1}
      onKeyDown={closeOnEscape}
    >
      <header class="workspace-threads__header">
        <h2 class="text-sm font-medium">Threads</h2>
        <ActionButton
          type="button"
          variant="ghost"
          size="icon-sm"
          tooltip="Collapse threads"
          aria-label="Collapse threads"
          onClick={() => props.onClose()}
        >
          <PanelRightClose aria-hidden="true" />
        </ActionButton>
      </header>
      <div class="workspace-threads__body">
        <Show
          when={(() => {
            const workspaceId = props.workspaceId
            const selection = workspaceId ? machineSelection(workspaceId) : undefined
            return workspaceId && selection?.machines.length
              ? { workspaceId, selection }
              : undefined
          })()}
        >
          {(current) => (
            <section aria-label="Machine">
              <MachinePicker
                machines={current().selection.machines}
                choice={current().selection.choice}
                notice={false}
                onChoose={(deviceId) => chooseMachine(current().workspaceId, deviceId)}
              />
            </section>
          )}
        </Show>
        <Show
          when={(() => {
            const state = props.access?.state
            return state && state !== 'approved' ? state : undefined
          })()}
        >
          {(state) => <ApprovalPending state={state()} onReview={props.access?.onReview} />}
        </Show>
        <Show when={props.spendAlert?.notice}>
          {(notice) => (
            <SpendAlertBanner notice={notice()} onDismiss={() => props.spendAlert?.onDismiss()} />
          )}
        </Show>
        <Show when={props.approvals}>
          {(approvals) => (
            <ApprovalRequests
              requests={approvals().requests}
              onApprove={approvals().onApprove}
              onDeny={approvals().onDeny}
            />
          )}
        </Show>
        <Show when={props.memoryProposals}>
          {(memory) => (
            <CortanaMemoryProposals
              proposals={memory().proposals}
              canDecide={props.isOwner === true}
              onDecide={memory().onDecide}
              onReconcile={memory().onReconcile}
            />
          )}
        </Show>
        <Show
          when={props.workspaceId && props.channelId}
          fallback={<EmptyDescription>Open a conversation to see its threads.</EmptyDescription>}
        >
          <Show when={read().state === 'unavailable'}>
            <EmptyDescription role="status">
              Threads could not be read right now.{' '}
              <Button size="sm" variant="ghost" onClick={() => void refresh()}>
                Retry
              </Button>
            </EmptyDescription>
          </Show>
          <Show when={stale()}>
            <EmptyDescription role="status">
              Reconnecting. These threads may be out of date.{' '}
              <Button size="sm" variant="ghost" onClick={() => void refresh()}>
                Retry
              </Button>
            </EmptyDescription>
          </Show>
          <Show when={read().state === 'loading'}>
            <EmptyDescription role="status">Loading threads…</EmptyDescription>
          </Show>
          <Show when={read().state === 'ready' && !turn()}>
            <EmptyDescription>
              No threads yet. They appear here when the agent starts work in this conversation.
            </EmptyDescription>
          </Show>
          <Show when={turn()}>
            {(current) => (
              <>
                <section aria-label="Lead thread" class="workspace-threads__lead">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-medium">Lead</span>
                    <Badge variant="outline">{turnStateLabel(current())}</Badge>
                  </div>
                  <Show when={props.onOpenSession && current().runtimeSessionId}>
                    {(sessionId) => openInDev(sessionId())}
                  </Show>
                  <Show when={current().dispatchId}>
                    <LeadApprovalDecision
                      approvals={pendingLeadApprovals(progress.events())}
                      canDecide={props.isOwner === true}
                      onDecide={(approval, decision) => {
                        const dispatchId = current().dispatchId
                        if (!props.workspaceId || !dispatchId)
                          return Promise.reject(new Error('The lead turn is not dispatched.'))
                        return props.client.answerLeadApproval(props.workspaceId, {
                          dispatchId,
                          approvalId: approval.approvalId,
                          effectDigest: approval.effectDigest,
                          decision,
                        })
                      }}
                    />
                    <LeadTurnTranscript
                      events={progress.events()}
                      state={progress.state()}
                      onAnswerQuestion={answerQuestion}
                    />
                  </Show>
                </section>
                <Show when={current().dispatchId}>
                  <LeadChildJobs
                    client={props.client}
                    workspaceId={props.workspaceId!}
                    intentId={current().intentId}
                    live={live()}
                    onOpenSession={props.onOpenSession}
                  />
                </Show>
                <Show when={turns().length > 1}>
                  <section aria-label="Earlier threads" class="workspace-threads__earlier">
                    <h3 class="text-sm font-medium">Earlier</h3>
                    <ul>
                      <For each={turns().slice(1)}>
                        {(earlier, index) => (
                          <li class="flex flex-wrap items-center gap-2">
                            <span class="text-sm">Turn {turns().length - 1 - index()}</span>
                            <Badge variant="outline">{turnStateLabel(earlier)}</Badge>
                            <Show when={props.onOpenSession && earlier.runtimeSessionId}>
                              {(sessionId) => openInDev(sessionId())}
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </section>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </aside>
  )
}
