import type { JSX } from '@solidjs/web'
import {
  MachineNotConnectedError,
  type AgentHqApiClient,
  type ApiLeadTurnStatus,
} from '@adea-ai/api-client'
import type { LeadQuestionAnswerErrorCode } from '@adea-ai/api-client/relay-lead'
import type { RuntimeQuestionAnswer, RuntimeQuestionRequest } from '@adea-ai/types/dev-runtime'
import { Avatar, AvatarFallback } from '@adea-ai/ui/components/ui/avatar'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { Button } from '@adea-ai/ui/components/ui/button'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { statusDotVariants, type StatusTone } from '@adea-ai/ui/components/ui/status-chip'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@adea-ai/ui/components/ui/tabs'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Loading,
  onCleanup,
  onSettled,
  Show,
} from 'solid-js'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'

import { PixelResizeHandle } from '@adea-ai/ui/components/layout/pixel-resize-handle'
import { AGENT_THREADS_OVERLAY_QUERY } from './agent-threads-layout'
import {
  AGENT_THREADS_MIN_WIDTH,
  agentThreadsMaxWidth,
  clampAgentThreadsWidth,
  persistAgentThreadsWidth,
  readAgentThreadsWidth,
} from './agent-threads-width'
import {
  ApprovalPending,
  ApprovalRequests,
  SpendAlertBanner,
  type ApprovalRequest,
} from './approval-requests'
import type { CortanaProposalView } from './cortana-add-on'
import type { AutomationsService, SpendAlertNotice } from './platform'
import type { AutomationsAgent } from './agent-automations-agent'
import type { AgentResultsPort } from './agent-results'
import type { ResultsAgent } from './agent-results-model'
import { CortanaMemoryProposals } from './cortana-memory-proposals'
import { LeadApprovalDecision, pendingLeadApprovals } from './lead-approval-decision'
import { AgentChildThread } from './agent-child-thread'
import { childHandoff, subagentProgress } from './agent-thread-handoff'
import { leadChildJobRows, type LeadChildJobsRead } from './lead-child-jobs-state'
import { useLeadChildren } from './lead-children'
import { useLeadTurnEvents } from './lead-turn-events'
import { LeadTurnTranscript } from './lead-turn-transcript'
import { useViewActive } from './view-active'
import { registerMessageThreadHost } from './message-thread-host'
import { visibleInterval } from './visible-interval'
import { leadTurnCanCancel } from './lead-turn-state'
import type { RelayAccessState } from './relay-access'
import { Skeleton } from '@adea-ai/ui/components/ui/skeleton'

// The Automations tab loads on first open, so Agent view pays nothing for it until then.
const AgentAutomations = lazy(() =>
  import('./agent-automations').then((module) => ({ default: module.AgentAutomations }))
)

/**
 * Agent view's Automations tab (adea#441): the shown agent's automations on this computer's agent
 * host. Desktop only; without it the sidebar is Threads alone.
 */
export type AgentThreadsAutomations = Readonly<{
  service: AutomationsService
  agent: AutomationsAgent | undefined
  /** Above the list: the Background work card (adea#442). */
  header?: JSX.Element
}>

// Results loads on first open too.
const AgentResults = lazy(() =>
  import('./agent-results').then((module) => ({ default: module.AgentResults }))
)

/**
 * Agent view's Results tab (adea#447): what the shown agent's Tasks and conversation produced,
 * read through the viewer's own client.
 */
export type AgentThreadsResults = Readonly<{
  port: AgentResultsPort
  agent: ResultsAgent | undefined
  onOpenTask?: (taskId: string) => void
  onOpenConversation?: (channelId: string) => void
}>

export type AgentThreadsPort = Pick<
  AgentHqApiClient,
  | 'getChannelLeadTurns'
  | 'getLeadTurnChildren'
  | 'cancelLeadTurnChild'
  | 'leadTurnEvents'
  | 'leadSessionEvents'
  | 'messageLeadChild'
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
  if (error instanceof MachineNotConnectedError) return 'Connect one of your machines to answer.'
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

const overlaid = () => {
  try {
    return window.matchMedia(AGENT_THREADS_OVERLAY_QUERY).matches
  } catch {
    return false
  }
}

const turnStateLabel = (turn: ApiLeadTurnStatus) => turn.state.replaceAll('_', ' ')
/** The read lists the channel's recent turns; older ones beyond it stay in the transcript. */
const RECENT_TURNS = 20
/** How often an open Threads panel with no running turn re-reads the conversation's turns. */
const THREADS_IDLE_POLL_MS = 30_000

/** A dot for a thread's tab: live while it runs, quiet once it ends. */
function threadTone(state: string): StatusTone {
  if (state === 'running' || state === 'dispatched' || state === 'requested') return 'info'
  if (state === 'awaiting_input' || state === 'manual_intervention') return 'warning'
  if (state === 'failed' || state === 'cancelled' || state === 'timed_out') return 'danger'
  return 'neutral'
}

const DISPATCH_ID = /^dispatch_[a-f0-9]{32}$/
const PROJECT_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * The session Dev opens for a lead turn. A turn this machine's Pi host runs reports its engine
 * session (`ses_…`) as its `runtimeSessionId`, but the host lists the turn as `pi-lead:<dispatchId>`
 * and never lists that engine session on its own, so Dev could not read it. A lead turn that runs
 * in a project's own session (a UUID) opens that session.
 */
function leadDevSessionId(
  turn: Readonly<{ dispatchId?: string | null; runtimeSessionId?: string | null }>
): string | undefined {
  const session = turn.runtimeSessionId ?? undefined
  if (session && PROJECT_SESSION_ID.test(session)) return session
  if (turn.dispatchId && DISPATCH_ID.test(turn.dispatchId)) return `pi-lead:${turn.dispatchId}`
  return session
}

/**
 * Agent view's right sidebar: every agent the durable lead runs for the open conversation, each
 * as its own chat thread. The newest lead turn's tabs are Octy (the lead) and one per child job
 * it started; a job's tab shows what Octy asked it, its own run as a transcript, and a reply box
 * that reaches the job while it runs. Earlier turns follow, newest first. A thread's session also
 * opens in Dev, where it shows as a terminal or a chat.
 */
export function AgentThreads(props: {
  client: AgentThreadsPort
  workspaceId: string | undefined
  channelId: string | null
  onOpenSession?: (runtimeSessionId: string) => void
  renderAgentPane?: (runtimeSessionId: string) => JSX.Element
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
  automations?: AgentThreadsAutomations
  results?: AgentThreadsResults
  onClose: () => void
}) {
  const [panelTab, setPanelTab] = createSignal<'threads' | 'automations' | 'results'>('threads')
  const showsAutomations = () => panelTab() === 'automations' && props.automations !== undefined
  const showsResults = () => panelTab() === 'results' && props.results !== undefined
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
  // The conversation a read is for. The effect below tracks it, so a new client or conversation
  // reads again; a poll or a handler reads it as it is.
  const conversation = () => ({
    client: props.client,
    workspaceId: props.workspaceId,
    channelId: props.channelId,
  })
  const refresh = async (input = conversation()) => {
    const current = ++epoch
    const { client, workspaceId, channelId } = input
    if (!workspaceId || !channelId) return
    try {
      const response = await client.getChannelLeadTurns(workspaceId, channelId, {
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

  const turns = () => {
    const value = read()
    return value.state === 'ready' ? value.turns : []
  }
  const turn = () => turns()[0] ?? null
  const openInDev = (sessionId: () => string) => (
    <Button size="sm" variant="outline" onClick={() => props.onOpenSession?.(sessionId())}>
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
  // The turn's child jobs, one thread each; read once the turn is dispatched. A memo, so a
  // re-read of the same turn keeps the jobs already read instead of starting over.
  const childIntent = createMemo(() => (turn()?.dispatchId ? turn()!.intentId : undefined))
  const children = useLeadChildren({
    client: props.client,
    workspaceId: () => props.workspaceId,
    intentId: childIntent,
    live,
    observed: () => subagentProgress(progress.events()),
  })
  const childRows = () => {
    const value = children.read()
    return value?.availability === 'available'
      ? leadChildJobRows(value.children, children.pending()).map((row, index) => ({
          row,
          child: value.children[index]!,
        }))
      : []
  }
  // Each child keeps one rendered thread across polls: the list is keyed by delegation id, and
  // a thread reads its row by id, so a refresh updates it in place (its draft, retry id and
  // stream survive) instead of recreating it.
  const childIds = createMemo(() => childRows().map(({ row }) => row.delegationId), {
    equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
  })
  const childRow = (delegationId: string) =>
    childRows().find(({ row }) => row.delegationId === delegationId)
  // A new turn opens on Octy; a re-read of the same turn keeps the open tab, and a tab whose job
  // is gone falls back to Octy.
  const turnIntent = createMemo(() => turn()?.intentId)
  const [tab, setTab] = createSignal(() => {
    void turnIntent()
    return 'lead'
  })
  const selectedTab = () =>
    tab() === 'lead' || childRows().some(({ row }) => row.delegationId === tab()) ? tab() : 'lead'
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
  // A turn that is running is read every 5 seconds. An idle panel is read every 30, so a turn
  // started from the composer (which this panel is not told about) still shows up on its own.
  // A view kept mounted behind another one does not poll, and neither does a hidden window
  // (each read is a dozen database statements against the hosted daily query quota); showing
  // either again reads at once.
  const active = useViewActive()
  const pollMs = createMemo(() => (active() ? (live() ? 5_000 : THREADS_IDLE_POLL_MS) : undefined))
  createEffect(pollMs, (ms) => {
    if (ms === undefined) return
    return visibleInterval(() => void refresh(), ms)
  })
  // A new conversation (or client) starts over from loading; the same one shown again after
  // being kept hidden re-reads in place.
  let previous: { input: ReturnType<typeof conversation>; shown: boolean } | undefined
  createEffect(
    () => ({ input: conversation(), shown: active() }),
    (next) => {
      const last = previous
      previous = next
      const sameConversation =
        last !== undefined &&
        last.input.client === next.input.client &&
        last.input.workspaceId === next.input.workspaceId &&
        last.input.channelId === next.input.channelId
      if (!sameConversation) {
        setRead({ state: 'loading' })
        void refresh(next.input)
      } else if (next.shown && !last.shown) void refresh(next.input)
    }
  )
  // Back online, read at once rather than waiting out the poll.
  const reconnect = () => void refresh()
  onSettled(() => {
    window.addEventListener('online', reconnect)
    return () => window.removeEventListener('online', reconnect)
  })
  // Over the conversation (narrow windows) Threads takes focus when it opens and Escape
  // closes it; the shell returns focus to the toggle. Beside the conversation it stays put.
  let panel: HTMLElement | undefined
  onSettled(() => {
    if (overlaid()) panel?.focus()
  })
  // Resized on its inner edge like the workspace sidebar and Dev's utility panes, and kept on
  // this device. Over the conversation (narrow windows) it keeps its fixed overlay width.
  const [width, setWidth] = createSignal(readAgentThreadsWidth())
  const [viewportWidth, setViewportWidth] = createSignal(
    typeof window === 'undefined' ? 1280 : window.innerWidth
  )
  const measure = () => setViewportWidth(window.innerWidth)
  onSettled(() => {
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  })
  createEffect(
    () => clampAgentThreadsWidth(width(), viewportWidth()),
    (shown) => {
      panel?.style.setProperty('--workspace-threads-width', `${shown}px`)
    }
  )
  // The slot a message's thread opens in, while this panel sits beside the conversation. Over it
  // (narrow windows) the conversation keeps the thread in its own column, as before.
  const [messageThreadSlot, setMessageThreadSlot] = createSignal<HTMLDivElement | undefined>(
    undefined,
    {
      ownedWrite: true,
    }
  )
  createEffect(
    () => (overlaid() ? undefined : messageThreadSlot()),
    (slot) => (slot ? registerMessageThreadHost(slot) : undefined)
  )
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
      tabindex={-1}
      onKeyDown={closeOnEscape}
    >
      <div class="workspace-threads__splitter">
        <PixelResizeHandle
          side="right"
          grip="rung"
          value={clampAgentThreadsWidth(width(), viewportWidth())}
          minimum={AGENT_THREADS_MIN_WIDTH}
          maximum={agentThreadsMaxWidth(viewportWidth())}
          step={16}
          label="Resize Threads"
          onChange={(next) => setWidth(clampAgentThreadsWidth(next, viewportWidth()))}
          onCommit={persistAgentThreadsWidth}
        />
      </div>
      {/* A message's thread opens here, at the panel's full width, in place of the agent threads
        below (conventional-workspace.css hides them while it is open). */}
      <div
        class="workspace-threads__message-thread"
        data-message-thread-host=""
        ref={setMessageThreadSlot}
      />
      {/* The top bar's threads toggle collapses this panel; Escape closes it as an overlay. */}
      <header class="flex items-center gap-2 py-2 ps-3 pe-2">
        <Show
          when={props.automations || props.results}
          fallback={<h2 class="text-sm font-medium">Threads</h2>}
        >
          <Tabs
            value={panelTab()}
            onChange={(value: string) =>
              setPanelTab(value === 'automations' || value === 'results' ? value : 'threads')
            }
          >
            <TabsList aria-label="Agent work">
              <TabsTrigger value="threads">Threads</TabsTrigger>
              <Show when={props.automations}>
                <TabsTrigger value="automations" data-threads-automations-tab="">
                  Automations
                </TabsTrigger>
              </Show>
              <Show when={props.results}>
                <TabsTrigger value="results" data-threads-results-tab="">
                  Results
                </TabsTrigger>
              </Show>
            </TabsList>
          </Tabs>
        </Show>
      </header>
      <Show when={showsAutomations() ? props.automations : undefined}>
        {(automations) => (
          <Loading fallback={<LoadingSkeleton label="Loading automations" count={3} />}>
            <AgentAutomations
              service={automations().service}
              workspaceId={props.workspaceId}
              agent={automations().agent}
              header={automations().header}
              onOpenSession={props.onOpenSession}
            />
          </Loading>
        )}
      </Show>
      <Show when={showsResults() ? props.results : undefined}>
        {(results) => (
          <Loading fallback={<LoadingSkeleton label="Loading results" count={3} />}>
            <AgentResults
              port={results().port}
              workspaceId={props.workspaceId}
              agent={results().agent}
              channelId={props.channelId}
              onOpenTask={results().onOpenTask}
              onOpenConversation={results().onOpenConversation}
            />
          </Loading>
        )}
      </Show>
      <div
        class="flex flex-col gap-3 overflow-y-auto px-3 pb-3"
        data-threads-body=""
        hidden={showsAutomations() || showsResults()}
      >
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
            {/* The tabs and rows to come, as skeletons: no caption while threads load. */}
            <div
              class="flex flex-col gap-3 p-1"
              role="status"
              aria-busy="true"
              aria-label="Loading threads"
              data-agent-threads-loading=""
            >
              <div class="flex gap-2" aria-hidden="true">
                <Skeleton class="h-7 w-20" />
                <Skeleton class="h-7 w-24" />
              </div>
              <For each={[0, 1, 2]}>{() => <Skeleton class="h-9 w-full" aria-hidden="true" />}</For>
            </div>
          </Show>
          <Show when={read().state === 'ready' && !turn()}>
            <EmptyDescription>
              No threads yet. They appear here when the agent starts work in this conversation.
            </EmptyDescription>
          </Show>
          <Show when={turn()}>
            {(current) => (
              <>
                <Tabs value={selectedTab()} onChange={setTab}>
                  <TabsList aria-label="Agents in this turn" class="overflow-x-auto">
                    <TabsTrigger value="lead" class="whitespace-nowrap">
                      <Avatar size="xs" aria-hidden="true">
                        <AvatarFallback content="O" />
                      </Avatar>
                      Octy
                      <span
                        class={statusDotVariants({ tone: threadTone(current().state) })}
                        aria-hidden="true"
                      />
                    </TabsTrigger>
                    <For each={childIds()}>
                      {(delegationId) => (
                        <Show when={childRow(delegationId)}>
                          {(entry) => (
                            <TabsTrigger value={delegationId} class="whitespace-nowrap">
                              <Avatar size="xs" aria-hidden="true">
                                <AvatarFallback
                                  content={entry().row.role.slice(0, 1).toUpperCase()}
                                />
                              </Avatar>
                              {entry().row.role}
                              <span
                                class={statusDotVariants({ tone: threadTone(entry().row.state) })}
                                aria-hidden="true"
                              />
                            </TabsTrigger>
                          )}
                        </Show>
                      )}
                    </For>
                  </TabsList>
                  <TabsContent value="lead">
                    <section aria-label="Lead thread" class="flex flex-col items-start gap-2">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="text-sm font-medium">Octy</span>
                        <Badge variant="outline">{turnStateLabel(current())}</Badge>
                        <Show when={props.onOpenSession && leadDevSessionId(current())}>
                          {(sessionId) => openInDev(sessionId)}
                        </Show>
                      </div>
                      <Show when={props.renderAgentPane && leadDevSessionId(current())} keyed>
                        {(sessionId) => props.renderAgentPane?.(sessionId)}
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
                          clampProse
                        />
                      </Show>
                    </section>
                    <Show when={current().dispatchId}>
                      <section aria-label="Lead child jobs" class="workspace-threads__jobs">
                        <Show
                          when={
                            children.read()?.availability === 'unavailable'
                              ? (children.read() as Extract<
                                  LeadChildJobsRead,
                                  { availability: 'unavailable' }
                                >)
                              : undefined
                          }
                        >
                          {(value) => (
                            <EmptyDescription role="status">
                              {value().message}{' '}
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => void children.refresh()}
                              >
                                Refresh jobs
                              </Button>
                            </EmptyDescription>
                          )}
                        </Show>
                        <Show
                          when={
                            children.read()?.availability === 'available' &&
                            childRows().length === 0
                          }
                        >
                          <EmptyDescription>
                            The lead has not started any child jobs.
                          </EmptyDescription>
                        </Show>
                        <Show
                          when={(() => {
                            const value = children.read()
                            return value?.availability === 'available' && !value.complete
                              ? value
                              : undefined
                          })()}
                        >
                          {(value) => (
                            <EmptyDescription>
                              Showing {value().children.length} of {value().totalChildren} child
                              jobs.
                            </EmptyDescription>
                          )}
                        </Show>
                      </section>
                    </Show>
                  </TabsContent>
                  <For each={childIds()}>
                    {(delegationId) => (
                      <TabsContent value={delegationId}>
                        <Show when={childRow(delegationId)}>
                          {(entry) => (
                            <AgentChildThread
                              client={props.client}
                              workspaceId={props.workspaceId!}
                              dispatchId={current().dispatchId!}
                              messageId={current().messageId}
                              child={entry().child}
                              handoff={childHandoff(progress.events(), delegationId)}
                              onOpenSession={props.onOpenSession}
                              renderAgentPane={props.renderAgentPane}
                              cancel={entry().row.cancel}
                              onCancel={() => void children.cancel(delegationId, entry().row.role)}
                            />
                          )}
                        </Show>
                      </TabsContent>
                    )}
                  </For>
                </Tabs>
                <Show when={children.notice()}>
                  {(message) => <EmptyDescription role="status">{message()}</EmptyDescription>}
                </Show>
                <Show when={turns().length > 1}>
                  <section
                    aria-label="Earlier threads"
                    class="flex flex-col gap-2 border-t border-border pt-3"
                  >
                    <h3 class="text-sm font-medium">Earlier</h3>
                    <ul class="flex flex-col gap-2">
                      <For each={turns().slice(1)}>
                        {(earlier, index) => (
                          <li class="flex flex-wrap items-center gap-2">
                            <span class="text-sm">Turn {turns().length - 1 - index()}</span>
                            <Badge variant="outline">{turnStateLabel(earlier)}</Badge>
                            <Show when={props.onOpenSession && leadDevSessionId(earlier)}>
                              {(sessionId) => openInDev(sessionId)}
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
