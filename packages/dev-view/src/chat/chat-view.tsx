import {
  createEffect,
  createMemo,
  For,
  onCleanup,
  onSettled,
  Show,
  createSignal,
  untrack,
  createUniqueId,
  flush as flushUpdates,
} from 'solid-js'
import { type JSX } from '@solidjs/web'

import { HarnessMark } from '../harness-mark'
import {
  createNoticeToast,
  dismissNotice,
  notify,
  type NotifyTone,
} from '@adea-ai/app-ui/lib/notify'

import type {
  ChatConversation,
  ChatConversationModel,
  ConversationLaunchInput,
  TerminalHandoff,
  TranscriptAccumulator,
} from './model'
import {
  createTranscriptAccumulator,
  transcriptWindow,
  bindCheckpointRestore,
  type AttachmentPort,
  createCheckpointRestorer,
  type CheckpointRestorePort,
  type CheckpointRestored,
  type FollowUpQueuePort,
  type SteerPort,
} from './model'
import {
  ChatComposer,
  type ChatComposerProps,
  type ChatDraftChange,
  type ChatInputAuthority,
} from './chat-composer'
import {
  ChatTranscript,
  createChatTranscriptNoticeToasts,
  type ChatTranscriptProps,
} from './chat-transcript'
import { useOutputDetail } from './output-detail'
import {
  afterRendererPaint,
  createRendererFirstReply,
  type ReplyPaintTarget,
} from './model/renderer-first-reply'
import { createFollowUpsBinding } from './chat-follow-ups'
import { createSteerBinding } from './chat-steer'
import { createAttachmentsBinding, type AttachmentsBinding } from './chat-attachments'
import { DirectSessionHandoffControls } from './handoff-controls'
import { createAgentActions, type AgentActionsHost } from './agent-actions'
import {
  deriveDirectSessionHandoff,
  deriveHandoffInputFromConversation,
  handoffUnknownOutcomeMessage,
  initialHandoffActionState,
  isHandoffOutcomeUnknown,
  runHandoffActionOnce,
  type DirectSessionHandoffSupply,
  type DirectSessionHandoffView,
  type HandoffActionKind,
  type HandoffActionState,
} from './model/handoff'
import { createHistoryControl, type HistoryControlState } from './model/history-control'
import {
  createChatRunStateCache,
  nativeCallOpen,
  nativeTurnOpen,
  sessionRunRelaunchInput,
  type SessionEndedRun,
  type SessionRunRecord,
} from './model/terminal-run'
import type { ChatUsageFigures, ChatUsageModel } from './model/usage'
import type { ChatCommandSuggestion } from './model/available-commands'
import { createChatViewFacts, createRunCreatedIndex } from './chat-view-facts'
import { createFocusKeeper } from '../focus-return'
import { keepEqual } from '../source-control-app/model/keep-equal'
import { tuiBridge } from '../terminal/tui-bridge'
import { createTuiConversation } from './tui-conversation'
import { LiveSessionModelControls, type LiveHarnessOffer } from './live-session-controls'
import { TuiPromptPanel, TuiTranscript } from './tui-transcript'
import { tuiScreenTail } from './model/tui-reply'
import { Suggestion, Suggestions } from '@adea-ai/ui/components/composites/suggestion'
import './chat.css'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Chat, ChatHeader } from '@adea-ai/ui/components/composites/chat'

/** Handoff section with provably reactive action state: the busy/error
 *  signals are read inside this component's own render, so no captured
 *  snapshot can go stale. */
function HandoffLiveSection(props: {
  view: DirectSessionHandoffView
  onLeadStop?: () => void | Promise<void>
  onSessionStop?: () => void | Promise<void>
  onJobCancel?: (jobId: string) => void | Promise<void>
  onOpenChild?: (delegationId: string) => void | Promise<void>
  childOpening?: boolean
  openableChildIds?: readonly string[]
  onCancelChild?: (delegationId: string, role: string) => void | Promise<void>
  childCancelPending?: readonly string[]
  childCancelNotice?: string
  onRequestHandoff?: () => void | Promise<void>
  onReconnect?: () => void | Promise<void>
  onRefreshLead?: () => void | Promise<void>
  leadUnwiredReason?: string
  actionState: () => HandoffActionState
}): JSX.Element {
  const busy = (): HandoffActionKind | undefined => {
    const state = props.actionState()
    return state.status === 'busy' ? state.action : undefined
  }
  const error = (): string | undefined => {
    const state = props.actionState()
    if (state.status !== 'error') return undefined
    return state.outcomeUnknown === true
      ? handoffUnknownOutcomeMessage(state.action, state.message)
      : state.message
  }
  const outcomeUnknown = (): HandoffActionKind | undefined => {
    const state = props.actionState()
    return state.status === 'error' && state.outcomeUnknown === true ? state.action : undefined
  }
  return (
    <DirectSessionHandoffControls
      view={props.view}
      onLeadStop={props.onLeadStop}
      onSessionStop={props.onSessionStop}
      onJobCancel={props.onJobCancel}
      onOpenChild={props.onOpenChild}
      childOpening={props.childOpening}
      openableChildIds={props.openableChildIds}
      onCancelChild={props.onCancelChild}
      childCancelPending={props.childCancelPending}
      childCancelNotice={props.childCancelNotice}
      onRequestHandoff={props.onRequestHandoff}
      onReconnect={props.onReconnect}
      onRefreshLead={props.onRefreshLead}
      leadUnwiredReason={props.leadUnwiredReason}
      busyAction={busy()}
      actionError={error()}
      actionOutcomeUnknown={outcomeUnknown()}
    />
  )
}

export type ChatViewProps = Readonly<{
  conversation: ChatConversation
  /**
   * The pane's terminal, for a chat over an agent launched alongside the session's own run (a
   * second agent in another pane of the session): chat follows only the run bound to it, and
   * leaves the session's own run (its state, restart and hand-offs) to that run's chat. Absent,
   * chat is the session's own and leaves out the runs launched alongside it.
   */
  terminalId?: string
  model?: Pick<ChatConversationModel, 'openTranscript' | 'send' | 'cancel'> &
    Partial<
      Pick<
        ChatConversationModel,
        | 'draftRevision'
        | 'setDraftIfCurrent'
        | 'createPasteBlockId'
        | 'followUps'
        | 'steer'
        | 'runState'
        | 'runs'
        | 'checkpointRestore'
        | 'attachments'
        | 'launch'
        | 'relaunch'
        | 'handoffToTerminal'
        | 'answerApproval'
        | 'answerQuestion'
        | 'create'
        | 'attach'
        | 'archive'
      >
    >
  /**
   * The host's queued-message port, when it is not the model's. Without either, no queue is
   * offered: queueing is a host capability, not something the surface can assume.
   */
  followUps?: FollowUpQueuePort
  /**
   * The host's steer for a running turn (`dev.session.steer`), when it is not the model's. Without
   * either, Steer stays disabled with its reason: a terminal is never typed into to steer it.
   */
  steer?: SteerPort
  /**
   * The host's checkpoint restore, when it is not the model's. Without either, no checkpoint
   * offers a restore even if the host marked it restorable.
   */
  checkpointRestore?: CheckpointRestorePort
  /** Local text-file attachments (`dev.session.attachmentUpload`); without a port there is no picker. */
  attachments?: AttachmentPort
  /**
   * The host restored the conversation: it continues as `restoredGeneration`. The surface does
   * not move itself; the parent loads the session the host now publishes.
   */
  onCheckpointRestored?: (restored: CheckpointRestored) => void
  authority?: ChatInputAuthority
  connected?: boolean
  awaitingApproval?: boolean
  onSend?: (text: string) => void | Promise<void>
  onSteer?: (text: string) => void | Promise<void>
  onStop?: () => void | Promise<void>
  onDraftChange?: ChatDraftChange
  draftRevision?: number
  decisionRequest?: ChatComposerProps['decisionRequest']
  decisionConsumer?: ChatComposerProps['decisionConsumer']
  /** The composer's dictation; absent, the composer has no microphone. */
  dictation?: ChatComposerProps['dictation']
  /** The host's Customize pins (harness, model, location); without it Customize pins nothing. */
  customization?: ChatComposerProps['customization']
  /**
   * What a harness installed on this machine offers, by installation id. Chat UI over a live TUI
   * shows the session's model and reasoning level from it and changes them in that TUI.
   */
  harnessOffer?: (installationId: string) => LiveHarnessOffer | undefined
  onResolveApproval?: ChatTranscriptProps['onResolveApproval']
  onResolveQuestion?: ChatTranscriptProps['onResolveQuestion']
  onJumpToTerminal?: () => void
  /**
   * Starts the harness of a structured run that ended (its process exited or crashed) again in
   * this session. Without it, the model's `launch` starts the same harness and profile; with
   * neither, the ended notice offers no restart.
   */
  onRestart?: (run: SessionEndedRun) => void | Promise<void>
  /**
   * The model's restart launched, or the session moved on to a newer generation (it was woken
   * from sleep): the conversation as the host now has it, for the parent.
   */
  onRestarted?: (conversation: ChatConversation) => void
  /**
   * Continue in CLI moved the session's agent into a terminal: the host shows that terminal in the
   * agent's pane. Without it (or the model's `handoffToTerminal`), chat offers no Continue in CLI.
   */
  onContinuedInTerminal?: (handoff: TerminalHandoff) => void
  autoAttach?: boolean
  /** The model this conversation runs, when the host knows it. Without one, context figures
   *  are drawn only if the generation reported a single model. */
  usageModel?: ChatUsageModel
  handoffView?: DirectSessionHandoffView
  /** Production supplier config: derives the handoff view from the live
   *  conversation plus surface facts, with model-backed default actions.
   *  Omit entirely and no handoff section renders (fixture-safe). */
  handoff?: DirectSessionHandoffSupply
  onLeadStop?: () => void | Promise<void>
  onSessionStop?: () => void | Promise<void>
  /**
   * Cancels one child job by id. Optional and host-supplied: the surface only forwards it, the
   * handoff model still decides per job whether it is cancellable, and an absent handler offers
   * no job control. It is never derived from the lead or session stop, and it is not wired to
   * any runtime operation here: durable job cancel waits on control-plane#935.
   */
  onJobCancel?: (jobId: string) => void | Promise<void>
  onOpenChild?: (delegationId: string) => void | Promise<void>
  childOpening?: boolean
  openableChildIds?: readonly string[]
  /**
   * Cancels one child reported by the children read, by delegation id: the lead-turn child
   * cancel command the Agent view's child-job rows send. Only that child stops. The handler
   * also marks the handoff supply as child-cancel wired, so the Job cancel row points at the
   * child rows instead of naming a missing contract.
   */
  onCancelChild?: (delegationId: string, role: string) => void | Promise<void>
  /** Delegations whose cancel request is in flight. */
  childCancelPending?: readonly string[]
  /** The outcome of the last child cancel request, in words. */
  childCancelNotice?: string
  onRequestHandoff?: () => void | Promise<void>
  onReconnectHandoff?: () => void | Promise<void>
  onRefreshLead?: () => void | Promise<void>
  /**
   * Whether a failed handoff action's request may already have been applied
   * (a transport loss after it left). Defaults to `HandoffOutcomeUnknownError`;
   * the surface then asks for a status check instead of offering a blind retry.
   */
  isHandoffOutcomeUnknown?: (error: unknown) => boolean
  /** Whether a failed handoff action lost a race with another tab or host; the lead facts are re-read. */
  isHandoffConflict?: (error: unknown) => boolean
  /**
   * This machine's agents, for Switch agent, Fork from turn and Compare (adea#399, adea#402), with
   * `runtime` for the worktree reads and creates they need. Without both, none is offered.
   */
  agentChoices?: AgentActionsHost['agentChoices']
  runtime?: AgentActionsHost['runtime']
  /** A switch, fork or comparison made or opened another conversation: the host shows it. */
  onOpenConversation?: AgentActionsHost['onOpenConversation']
  readingPosition?: ChatTranscriptProps['readingPosition']
  onReadingPositionChange?: (
    identity: Readonly<{ runtimeSessionId: string; generation: number }>,
    position: NonNullable<ChatTranscriptProps['readingPosition']>
  ) => void
}>

type StreamState = 'idle' | 'connecting' | 'connected' | 'disconnected'

/** How long the CLI's screen stays still, with a tool call open, before chat shows its question. */
const CLI_QUESTION_STILL_MS = 1_200

/** Run states after which nothing more happens in the run. */
const ENDED_RUN_STATES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'disconnected',
])

const sameRelaunch = (
  left: SessionEndedRun['relaunch'],
  right: SessionEndedRun['relaunch']
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.harnessInstallationId === right.harnessInstallationId &&
    left.agentProfileId === right.agentProfileId &&
    left.agentProfileVersion === right.agentProfileVersion &&
    left.modelId === right.modelId &&
    left.effort === right.effort)

const sameEndedRun = (
  left: SessionEndedRun | undefined,
  right: SessionEndedRun | undefined
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.harnessRunId === right.harnessRunId &&
    left.terminal === right.terminal &&
    left.detail === right.detail &&
    sameRelaunch(left.relaunch, right.relaunch))

/** A state that ends the live view, which `observe` acts on at once. */
const endsLiveView = (state: TranscriptAccumulator): boolean =>
  state.availability.status === 'stale_generation' ||
  state.availability.status === 'resync_required' ||
  state.streamClosed !== undefined

const requestFrame = (callback: () => void): number =>
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(callback)
    : (setTimeout(callback, 16) as unknown as number)
const cancelFrame = (handle: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle)
}

function initialTranscript(conversation: ChatConversation): TranscriptAccumulator {
  const accumulator =
    conversation.events.length === 0
      ? createTranscriptAccumulator({
          runtimeSessionId: conversation.runtimeSessionId,
          generation: conversation.generation,
          fromSequence: conversation.retention.oldestSequence ?? '0',
        })
      : transcriptWindow(conversation.events, {
          runtimeSessionId: conversation.runtimeSessionId,
          generation: conversation.generation,
          fromSequence: conversation.retention.oldestSequence ?? '0',
          limit: 1_000,
        })
  // A window the host reported as incomplete is not complete because it is empty here: the
  // thread never claims more than the conversation it was built from, until the stream
  // (which owns the window from then on) says otherwise.
  return conversation.retention.complete || !accumulator.retention.complete
    ? accumulator
    : { ...accumulator, retention: conversation.retention }
}

export function ChatView(props: ChatViewProps): JSX.Element {
  const [replyPaintTarget, setReplyPaintTarget] = createSignal<ReplyPaintTarget>()
  const rendererFirstReply = createRendererFirstReply(setReplyPaintTarget)
  // The host hands over a new conversation object for the same session on every draft
  // keystroke and refresh. Effects and derivations read these facts, not the object, so
  // only a real change of session, generation, lifecycle or projection reaches them:
  // reading the object restarted the transcript stream and asked for the run state on
  // every keystroke.
  // One read of the prop, in a tracked scope. A host's conditional expression reaches the
  // surface as a getter that builds a memo on each read, and Solid 2 refuses to build one in an
  // effect callback (the attach effect and the handoff fence read the conversation there).
  const conversation = createMemo(() => props.conversation)
  const sessionId = createMemo(() => conversation().runtimeSessionId)
  const generation = createMemo(() => conversation().generation)
  const lifecycle = createMemo(() => conversation().status)
  const projection = createMemo(() => conversation().projection)
  const timingScope = createMemo(
    () => ({
      runtimeSessionId: sessionId(),
      generation: generation(),
      accountId: conversation().scope.accountId,
      workspaceId: conversation().scope.workspaceId,
      runtimeNodeId: conversation().scope.runtimeNodeId,
      terminalId: props.terminalId,
    }),
    {
      equals: (left, right) =>
        left.runtimeSessionId === right.runtimeSessionId &&
        left.generation === right.generation &&
        left.accountId === right.accountId &&
        left.workspaceId === right.workspaceId &&
        left.runtimeNodeId === right.runtimeNodeId &&
        left.terminalId === right.terminalId,
    }
  )
  // Both start from the conversation as it opens; the attach effect below resets them per session.
  const [sessionTranscript, setTranscript] = createSignal<TranscriptAccumulator>(
    untrack(() => initialTranscript(conversation()))
  )
  const transcriptFacts = createChatViewFacts()
  const rawRunIndex = createRunCreatedIndex()
  // The runs this chat shows (`terminalId`): another agent's conversation in the same session is
  // left out, so two panes' chats never mix.
  const runIdentity = () => ({
    runtimeSessionId: sessionId(),
    generation: generation(),
    terminalId: props.terminalId,
  })
  // The host's records of the session's runs, read only while the event window has lost the
  // runs' own facts: the host replays a session's newest 500 events to a stream that opens, so a
  // long conversation opened again after an app restart no longer holds its run's `run.created`.
  // Without them chat could not tell the session runs in its terminal: it lost the TUI it drives
  // (the composer's model controls went, a message went through the host instead) and its log.
  const [runRecords, setRunRecords] = createSignal<readonly SessionRunRecord[]>([])
  const windowLostRuns = createMemo(() => {
    const window = sessionTranscript()
    return !window.retention.complete && !rawRunIndex.hasRunCreated(window.events, sessionId())
  })
  createEffect(
    () => ({
      lost: windowLostRuns(),
      model: props.model,
      runtimeSessionId: sessionId(),
      generation: generation(),
    }),
    ({ lost, model, runtimeSessionId }) => {
      setRunRecords([])
      if (!lost || !model?.runs) return
      let current = true
      model
        .runs(runtimeSessionId)
        .then((records) => {
          if (current) setRunRecords(records)
        })
        .catch(() => undefined)
      return () => {
        current = false
      }
    }
  )
  const runStateCache = createChatRunStateCache()
  const runState = createMemo(() =>
    runStateCache.derive(sessionTranscript().events, runIdentity(), runRecords())
  )
  const transcript = createMemo(() => {
    const window = sessionTranscript()
    const events = runState().events
    return events === window.events ? window : { ...window, events }
  })
  createEffect(timingScope, () => {
    rendererFirstReply.dispose()
    const current = untrack(conversation)
    if (
      rendererFirstReply.adoptInitial(current.scope, current.runtimeSessionId, current.generation)
    )
      rendererFirstReply.observe(untrack(transcript).events)
  })
  const paneChat = () => props.terminalId !== undefined
  const agentActions = createAgentActions({
    host: () => ({
      ...(props.agentChoices ? { agentChoices: props.agentChoices } : {}),
      ...(props.runtime ? { runtime: props.runtime } : {}),
      ...(props.onOpenConversation ? { onOpenConversation: props.onOpenConversation } : {}),
      // The host takes a same-session conversation as the session's new state, as after a restart.
      ...(props.onRestarted ? { onConversationChanged: props.onRestarted } : {}),
    }),
    model: () => props.model,
    conversation,
    events: () => transcript().events,
    historyComplete: () => transcript().retention.complete,
    draft: () => conversation().draft,
    paneChat,
  })
  const [streamState, setStreamState] = createSignal<StreamState>(
    untrack(() => (props.connected === false ? 'disconnected' : 'idle'))
  )
  const [streamError, setStreamError] = createSignal<string | undefined>()
  // A local harness's permission request is answered through the model when the host offers it
  // and the host passes no handler of its own; the model refuses any other request.
  const resolveApproval = (): ChatTranscriptProps['onResolveApproval'] => {
    if (props.onResolveApproval) return props.onResolveApproval
    const model = props.model
    return model?.answerApproval
      ? (event, decision) => model.answerApproval!(event, decision)
      : undefined
  }
  const answerQuestion = (): ChatTranscriptProps['onAnswerQuestion'] => {
    const model = props.model
    return model?.answerQuestion
      ? (_requestId, answers, _question, event) => model.answerQuestion!(event, answers)
      : undefined
  }
  // A harness launched into a terminal has no structured driver: chat says so and points at the
  // terminal, rather than "preparing" for as long as the CLI runs.
  const terminalRun = createMemo(() => runState().terminalRun, {
    equals: (left, right) =>
      left?.harnessRunId === right?.harnessRunId &&
      left?.terminalId === right?.terminalId &&
      left?.transcript === right?.transcript &&
      left?.installationId === right?.installationId &&
      left?.modelId === right?.modelId &&
      left?.effort === right?.effort &&
      left?.observedModelId === right?.observedModelId &&
      left?.observedEffort === right?.observedEffort,
  })
  const runsInTerminal = createMemo(() => terminalRun() !== undefined)
  // Chat UI for any CLI: the terminal the run lives in stays mounted under this chat, so chat types
  // into it and reads the replies off its screen, whether or not the harness has a structured
  // driver. Without that terminal mounted (another window shows it) chat points at the terminal.
  const terminalBridge = createMemo(() => tuiBridge(terminalRun()?.terminalId))
  const wrapsTerminal = createMemo(() => terminalBridge() !== undefined && !conversation().archived)
  const tui = createTuiConversation({
    runtimeSessionId: sessionId,
    sessionKey: () => `${sessionId()}:${terminalRun()?.terminalId ?? ''}`,
    bridge: terminalBridge,
  })
  // Chat UI is a view of the harness the TUI runs: where the host follows that harness's own
  // session log, the run's events are its real transcript (messages, tool calls, replies), drawn
  // like any structured run's, and chat only types the person's messages into the TUI. Switching
  // Agent view never stops, restarts or forks the harness. Elsewhere chat reads the CLI's screen.
  const followsLog = createMemo(() => wrapsTerminal() && terminalRun()?.transcript !== undefined)
  const logTurnOpen = createMemo(() => {
    const run = terminalRun()
    return (
      followsLog() && run !== undefined && nativeTurnOpen(transcript().events, run.harnessRunId)
    )
  })
  // A CLI whose turn is open (or that holds a tool call) with its screen still is most likely
  // asking the person (Claude Code's or Codex's permission menu): while it works its spinner keeps
  // the screen moving. The screen's bottom shows in chat with the keys that answer it.
  const [screenStill, setScreenStill] = createSignal(false)
  const [screenTail, setScreenTail] = createSignal('')
  createEffect(
    () => {
      const run = terminalRun()
      return followsLog() &&
        run !== undefined &&
        (logTurnOpen() || nativeCallOpen(transcript().events, run.harnessRunId))
        ? terminalBridge()
        : undefined
    },
    (bridge) => {
      setScreenStill(false)
      if (!bridge) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const wait = () => {
        setScreenStill(false)
        if (timer !== undefined) clearTimeout(timer)
        timer = setTimeout(() => {
          setScreenTail(tuiScreenTail(bridge.screen()))
          setScreenStill(true)
        }, CLI_QUESTION_STILL_MS)
      }
      wait()
      const unsubscribe = bridge.onChange(wait)
      return () => {
        unsubscribe()
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  )
  const cliQuestion = () => (screenStill() && screenTail() !== '' ? screenTail() : undefined)
  // The live session's model and reasoning pills: what the harness in the TUI runs, changed with
  // its own command typed into that TUI (same process, same conversation).
  const liveSession = createMemo(
    () => {
      const run = terminalRun()
      const installationId = run?.installationId
      const offer =
        wrapsTerminal() && installationId !== undefined
          ? props.harnessOffer?.(installationId)
          : undefined
      return run && offer ? { run, offer } : undefined
    },
    { equals: (left, right) => left?.run === right?.run && left?.offer === right?.offer }
  )
  // The harness that answers, whichever way it runs, for its icon beside "Thinking…".
  const answering = createMemo(
    () => {
      const installationId =
        terminalRun()?.installationId ??
        runRecords().findLast((run) => run.runtimeSessionId === sessionId())?.installationId
      const offer = installationId === undefined ? undefined : props.harnessOffer?.(installationId)
      return offer && { family: offer.family, name: offer.name }
    },
    { equals: (left, right) => left?.family === right?.family && left?.name === right?.name }
  )
  const agentMark = createMemo(() => {
    const harness = answering()
    return (
      harness &&
      (() => <HarnessMark harnessId={harness.family} name={harness.name} class="size-5" />)
    )
  })
  const liveModelControls = () => (
    <Show when={liveSession()} keyed>
      {(live) => (
        <LiveSessionModelControls
          harnessRunId={live.run.harnessRunId}
          launchedModelId={live.run.modelId}
          launchedEffort={live.run.effort}
          observedModelId={live.run.observedModelId}
          observedEffort={live.run.observedEffort}
          offer={live.offer}
          busy={followsLog() ? logTurnOpen() : tui.working()}
          send={(text) => tui.send(text)}
        />
      )}
    </Show>
  )
  // A handoff (Continue in CLI) is under way, and what it said when it failed.
  const [handingOff, setHandingOff] = createSignal(false)
  const [handoffError, setHandoffError] = createSignal<string | undefined>()
  const [mounted, setMounted] = createSignal(false)
  // Handoff action state (#1177): the single-flight action machine plus
  // the monotonic view/action epoch. Every session switch and every
  // admitted action start advances the epoch; late completions apply only
  // while it still reads the value captured at their admission. Session
  // identity alone cannot fence A -> B -> A, where an old A completion
  // would otherwise clear a new A action's busy state. All reset when the
  // selected session changes so one session's actions never leak into
  // another's.
  // The session's lifecycle stays `active` while its run waits for the next message, so the
  // host's own run state decides whether the "working" line and Stop show.
  const [runWaiting, setRunWaiting] = createSignal(false)
  // The run holds its turn for an approval: it waits on the person, and Stop still ends it.
  const [runAwaitingApproval, setRunAwaitingApproval] = createSignal(false)
  // A run that ended on its own (its terminal's process exited, or went with the app) leaves the
  // lifecycle `active`: chat follows the run's end, read from the session's own end facts or from
  // the host's run state, not the lifecycle.
  const [runStateEnded, setRunStateEnded] = createSignal(false)
  const runEnded = createMemo(() => runStateEnded() || runState().runEnded)
  const busy = () => lifecycle() === 'active' && !runEnded()
  const activeTurn = () =>
    followsLog() ? logTurnOpen() : wrapsTerminal() ? tui.working() : responding()
  // A structured run with no message handed to it yet (Start again) has nothing to work on: it
  // is waiting for the person, so the transcript never says it is working or responding.
  const awaitingFirstMessage = createMemo(() => runState().awaitingFirstMessage)
  const responding = () => busy() && !runWaiting() && !awaitingFirstMessage()
  const detail = useOutputDetail('chat')
  // A structured run whose harness ended (crashed, killed, or gone with an earlier app): the live
  // stream is not a live session, so chat says the harness ended and offers to start it again, as
  // an ended terminal offers a new one.
  const endedRun = createMemo(() => runState().endedRun, { equals: sameEndedRun })
  const [restarting, setRestarting] = createSignal(false)
  const [restartError, setRestartError] = createSignal<string | undefined>()
  // A pane's agent starts again from its own terminal (Show Agent TUI): a restart here would launch
  // the session's own harness.
  const canRestart = () =>
    !conversation().archived &&
    !paneChat() &&
    (props.onRestart !== undefined ||
      (props.model?.launch !== undefined && endedRun()?.relaunch !== undefined))
  // A restart reopens the ended run's conversation where the model can, else starts a fresh one.
  const relaunchRun = async (
    run: SessionEndedRun,
    input: ConversationLaunchInput
  ): Promise<ChatConversation> => {
    const model = props.model
    if (model?.relaunch) return model.relaunch(sessionId(), input, run.harnessRunId)
    if (!model?.launch) throw new Error('The harness cannot be started here.')
    return model.launch(sessionId(), input)
  }
  // Continue in CLI: the structured run (live, or ended) stops and the same harness reopens its
  // conversation in a new terminal, which the host shows in the agent's pane.
  const structuredRunId = () => {
    if (runsInTerminal() || paneChat()) return undefined
    const ended = endedRun()
    return ended
      ? ended.terminal
        ? undefined
        : ended.harnessRunId
      : conversation().activeHarnessRunId
  }
  const canContinueInCli = () =>
    !conversation().archived &&
    props.model?.handoffToTerminal !== undefined &&
    props.onContinuedInTerminal !== undefined &&
    structuredRunId() !== undefined
  const continueInCli = async () => {
    const runId = structuredRunId()
    const model = props.model
    if (!runId || !model?.handoffToTerminal || handingOff()) return
    setHandingOff(true)
    setHandoffError(undefined)
    try {
      const handoff = await model.handoffToTerminal(sessionId(), runId)
      props.onRestarted?.(handoff.conversation)
      props.onContinuedInTerminal?.(handoff)
    } catch (error) {
      setHandoffError(
        error instanceof Error ? error.message : 'The conversation did not move to the CLI.'
      )
    } finally {
      setHandingOff(false)
    }
  }
  const restart = async () => {
    const run = endedRun()
    if (!run || restarting()) return
    setRestarting(true)
    setRestartError(undefined)
    try {
      if (props.onRestart) await props.onRestart(run)
      else {
        const launch = sessionRunRelaunchInput(run)
        if (props.model?.launch && launch) {
          const launched = await relaunchRun(run, launch)
          props.onRestarted?.(launched)
        }
      }
    } catch (error) {
      setRestartError(error instanceof Error ? error.message : 'The harness did not start.')
    } finally {
      setRestarting(false)
    }
  }
  // Streamed tokens do not change the run's state; reading the window length
  // here asked the host for its runs on every token (and never again once the
  // window was full).
  const runCursor = createMemo(() => transcriptFacts.runStateCursor(transcript().events))
  createEffect(
    () => {
      // A new turn-moving event, status or generation can change the run's state, so each one
      // asks again.
      void runCursor()
      void lifecycle()
      void generation()
      // The host's run state is the session's own run's, not a pane's agent's.
      return { model: paneChat() ? undefined : props.model, runtimeSessionId: sessionId() }
    },
    ({ model, runtimeSessionId }) => {
      if (!model?.runState) {
        setRunWaiting(false)
        setRunAwaitingApproval(false)
        setRunStateEnded(false)
        return
      }
      let current = true
      model
        .runState(runtimeSessionId)
        .then((state) => {
          if (!current) return
          setRunWaiting(state === 'awaiting_input')
          setRunAwaitingApproval(state === 'awaiting_approval')
          setRunStateEnded(state !== undefined && ENDED_RUN_STATES.has(state))
        })
        .catch(() => undefined)
      return () => {
        current = false
      }
    }
  )
  const [handoffEpoch, setHandoffEpoch] = createSignal(0)
  const [handoffAction, setHandoffAction] = createSignal(initialHandoffActionState)
  // Earlier turns: the stream owns the history; this only mirrors whether more remain,
  // whether a load is running and whether the last one failed, per attachment.
  const [history, setHistory] = createSignal<HistoryControlState>({
    hasOlder: false,
    loading: false,
    failed: false,
  })
  const historyControl = createHistoryControl(setHistory)
  let closeStream: (() => void) | undefined
  let attachment = 0
  // The host refused the position the last stream was opened from; asking for it again
  // would be refused again, so the next attach starts from the beginning of the window.
  let cursorRejected = false

  // Waking a slept session (adea#394), or any relaunch the host made, starts a new session
  // generation, and the host ends this chat's stream as stale. The session itself goes on: chat
  // reads it again and, when it moved on, hands the new generation to the parent (`onRestarted`),
  // which re-attaches. While that read is out the stream's end is not reported as an error.
  const [followingGeneration, setFollowingGeneration] = createSignal<number | undefined>()
  const followNewerGeneration = async (runtimeSessionId: string, staleGeneration: number) => {
    const model = props.model
    const onMoved = props.onRestarted
    if (!model?.attach || !onMoved || untrack(followingGeneration) === staleGeneration) return
    setFollowingGeneration(staleGeneration)
    let moved = false
    try {
      const fresh = await model.attach(runtimeSessionId)
      const current =
        untrack(sessionId) === runtimeSessionId && untrack(generation) === staleGeneration
      if (
        current &&
        fresh.runtimeSessionId === runtimeSessionId &&
        fresh.generation > staleGeneration &&
        !fresh.archived
      ) {
        moved = true
        onMoved(fresh)
        flushUpdates()
      }
    } catch {
      // The stale notice stands: the session could not be read again.
    }
    // A parent that did not take the new generation leaves the stale notice to say so.
    if (!moved || untrack(generation) === staleGeneration) setFollowingGeneration(undefined)
  }

  const closeAttachment = () => {
    attachment += 1
    closeStream?.()
    closeStream = undefined
  }
  const detach = () => {
    closeAttachment()
    historyControl.detach()
  }

  const observeFirstReply = (next: TranscriptAccumulator) =>
    rendererFirstReply.tracking() &&
    rendererFirstReply.observe(
      runStateCache.derive(next.events, runIdentity(), runRecords()).events
    )

  const attach = async () => {
    const model = props.model
    if (!model) return
    detach()
    const currentAttachment = attachment
    const runtimeSessionId = sessionId()
    const openedGeneration = generation()
    setStreamState('connecting')
    setStreamError(undefined)
    const resumeFrom = cursorRejected
      ? '0'
      : (transcript().retention.newestSequence ?? conversation().retention.newestSequence ?? '0')
    // The refusal is spent only by an attachment that gets going: a failed open, or a handle
    // that has already ended, leaves the next attempt starting from the beginning too.
    let settled = false
    // The one place a transcript state is judged, for the state a handle opens with and for
    // every later one: an ended or stale stream is never shown as live.
    const observe = (next: TranscriptAccumulator): boolean => {
      observeFirstReply(next)
      setTranscript(next)
      if (!endsLiveView(next)) return false
      cursorRejected = next.streamClosed?.cursorRejected === true || (!settled && cursorRejected)
      detach()
      setStreamState('disconnected')
      if (next.availability.status === 'stale_generation')
        void followNewerGeneration(runtimeSessionId, openedGeneration)
      if (next.streamClosed !== undefined && next.availability.status !== 'stale_generation')
        setStreamError(
          next.streamClosed.cursorRejected
            ? 'Stream closed. Reconnect.'
            : 'The live stream closed. Reconnect to continue.'
        )
      return true
    }
    try {
      const handle = await model.openTranscript(runtimeSessionId, {
        fromSequence: resumeFrom,
      })
      if (
        currentAttachment !== attachment ||
        sessionId() !== runtimeSessionId ||
        generation() !== openedGeneration
      ) {
        handle.close()
        return
      }
      // Push, not poll: the transcript re-renders when a frame is accepted
      // rather than on a 10Hz timer that ran for the whole time the surface
      // was open, whether or not anything was streaming. Frames that land
      // within one animation frame are drawn once, with the newest state:
      // each draw re-projects the whole window, and a fast stream delivers
      // several frames per paint. An ending state (closed, stale, resync) and
      // a history page are drawn at once.
      let pending: TranscriptAccumulator | undefined
      let scheduled: number | undefined
      const flush = () => {
        if (scheduled !== undefined) cancelFrame(scheduled)
        scheduled = undefined
        const next = pending
        pending = undefined
        if (next === undefined || currentAttachment !== attachment) return
        historyControl.refresh()
        observe(next)
      }
      const unsubscribe = handle.subscribe((next) => {
        if (currentAttachment !== attachment) return
        const firstReply = observeFirstReply(next)
        pending = next
        // The first real reply should not wait behind the normal frame batch.
        // The same accumulator includes all earlier events, preserving their order.
        if (firstReply || endsLiveView(next)) flush()
        else scheduled ??= requestFrame(flush)
      })
      closeStream = () => {
        if (scheduled !== undefined) cancelFrame(scheduled)
        scheduled = undefined
        pending = undefined
        unsubscribe()
        handle.close()
      }
      if (observe(handle.state())) return
      settled = true
      cursorRejected = false
      const loadOlder = handle.loadOlder
      historyControl.attach({
        hasOlder: handle.hasOlder,
        // MessageScroller restores its place when the load resolves, so the
        // page it loaded must already be drawn.
        ...(loadOlder
          ? {
              loadOlder: async (options?: { signal?: AbortSignal }) => {
                await loadOlder(options)
                flush()
              },
            }
          : {}),
      })
      setStreamState('connected')
    } catch (error) {
      if (currentAttachment !== attachment) return
      setStreamState('disconnected')
      setStreamError(error instanceof Error ? error.message : 'Runtime stream unavailable.')
    }
  }

  onSettled(() => {
    setMounted(true)
  })
  createEffect(
    () => [mounted(), sessionId(), generation(), props.model, props.autoAttach] as const,
    ([ready]) => {
      if (!ready) return
      // A point-in-time restart: what it reads is the state at this change, not a dependency.
      untrack(() => {
        detach()
        setFollowingGeneration(undefined)
        setTranscript(initialTranscript(conversation()))
        setStreamState(props.connected === false ? 'disconnected' : 'idle')
        setStreamError(undefined)
        if (props.autoAttach !== false) void attach()
      })
    }
  )
  onCleanup(() => {
    // Finalize the local timing sample without writing to the unmounting view.
    rendererFirstReply.dispose(false)
    closeAttachment()
    historyControl.dispose()
  })

  const connected = () => props.connected ?? streamState() === 'connected'
  const status = () => transcript().availability.status
  const needsReconnect = () =>
    streamState() === 'disconnected' ||
    status() === 'resync_required' ||
    status() === 'stale_generation'
  // The composer's tray for the open session generation; set where the composer is built.
  let currentAttachments: AttachmentsBinding | undefined
  // Chat is a view of the session, not of one run: once the session's harness has ended (a CLI
  // that exited in its terminal leaves the lifecycle `completed`), a message starts the same
  // harness again in this session and hands it the message, instead of a dead composer.
  const restartLaunch = createMemo(() => {
    const run = endedRun()
    if (!run || conversation().archived || props.onSend || !props.model?.launch) return undefined
    return sessionRunRelaunchInput(run)
  })
  const deliver = async (text: string) => {
    if (wrapsTerminal()) return tui.send(text)
    if (props.onSend) return props.onSend(text)
    const tray = currentAttachments
    // The session the message is for: another may be shown by the time a restart answers.
    const target = conversation().runtimeSessionId
    const relaunch = restartLaunch()
    const ended = endedRun()
    const arriving = tray?.arriving()
    if (arriving && !(await arriving)) throw new Error('Not sent. A file could not be attached.')
    const attachmentIds = tray?.stored() ?? []
    if (relaunch && ended && props.model?.launch) {
      setRestartError(undefined)
      // Only text rides the launch; files go through the session's queue once the harness runs.
      const launched = await relaunchRun(
        ended,
        attachmentIds.length === 0 ? { ...relaunch, initialPrompt: text } : relaunch
      )
      props.onRestarted?.(launched)
      if (attachmentIds.length === 0) return
    }
    await props.model?.send(target, text, attachmentIds.length > 0 ? { attachmentIds } : undefined)
    tray?.sent(attachmentIds)
  }
  const send = async (text: string) => {
    if (props.onSend || (wrapsTerminal() && !followsLog())) return deliver(text)
    const trace = rendererFirstReply.begin({
      sessionId: sessionId(),
      generation: generation(),
      afterSequence: transcript().retention.newestSequence ?? '0',
      dimensions: {
        start: restartLaunch() ? 'cold' : runWaiting() ? 'warm' : 'unknown',
        checkout: 'existing',
        host: 'unknown',
        route: 'unknown',
        harness: 'unknown',
      },
    })
    if (trace === undefined) return deliver(text)
    const cancelAcceptance = afterRendererPaint(() => {
      if (document.visibilityState === 'visible') rendererFirstReply.acceptingPaint(trace)
    })
    try {
      await deliver(text)
    } catch (error) {
      cancelAcceptance()
      rendererFirstReply.refused(trace)
      throw error
    }
  }
  let fallbackPasteBlockId = 0
  const stop = async () => {
    if (wrapsTerminal()) return tui.stop()
    if (props.onStop) return props.onStop()
    if (props.model) await props.model.cancel(conversation().runtimeSessionId)
  }

  // Reset only when the SESSION changes: parent refreshes mint new
  // conversation objects for the same session (new generation, new draft
  // revision), and those must preserve receipts, conflicts, and in-flight
  // actions — currency against the canonical generation decides. A bare
  // `on(id)` effect cannot express this: it refires on every new object
  // even with an identical id, wiping a busy transfer mid-flight.
  let lastHandoffSessionId = untrack(() => conversation().runtimeSessionId)
  createEffect(sessionId, (current) => {
    if (current === lastHandoffSessionId) return
    lastHandoffSessionId = current
    setHandoffError(undefined)
    setHandoffAction(initialHandoffActionState)
    setHandoffEpoch((epoch) => epoch + 1)
  })

  const runHandoffAction = (
    action: HandoffActionKind,
    work: () => unknown | Promise<unknown>,
    onSuccess?: (result: unknown) => void
  ): Promise<'completed' | 'rejected' | 'superseded'> => {
    // Fence on session identity plus the monotonic view/action epoch: a
    // session switch or a newer admitted action invalidates this
    // invocation's epoch, so its late completion commits nothing (this is
    // what closes A -> B -> A).
    const fenceId = conversation().runtimeSessionId
    let admittedEpoch = -1
    return runHandoffActionOnce({
      current: handoffAction,
      commit: setHandoffAction,
      action,
      work,
      onAdmitted: () => {
        setHandoffEpoch((epoch) => {
          admittedEpoch = epoch + 1
          return epoch + 1
        })
      },
      isCurrent: () =>
        conversation().runtimeSessionId === fenceId && handoffEpoch() === admittedEpoch,
      isUnknownOutcome: props.isHandoffOutcomeUnknown ?? isHandoffOutcomeUnknown,
      ...(props.isHandoffConflict
        ? { isConflict: props.isHandoffConflict, onConflict: () => void props.onRefreshLead?.() }
        : {}),
      ...(onSuccess ? { onSuccess } : {}),
    })
  }

  // Stopping the LEAD runs only a caller-supplied canonical lead-turn
  // cancel: the bound harness stop below must never masquerade as it.
  const leadStopAction = (): void | Promise<void> | undefined => {
    if (!props.onLeadStop) return undefined
    return void runHandoffAction('lead_stop', () => props.onLeadStop?.())
  }

  // Stopping the SESSION run cancels the bound harness run. This is
  // session authority, visibly distinct from lead-turn cancellation.
  const sessionStopAction = (): void | Promise<void> => {
    if (props.onSessionStop) return props.onSessionStop()
    if (!props.model) return undefined
    return void runHandoffAction('session_stop', stop)
  }

  // Requesting lead coordination runs the caller-supplied admission
  // transport through the guarded runner: busy/error/epoch handling is
  // identical to the stop actions, and the caller refreshes observed
  // facts afterwards (directly or via onRefreshLead).
  const requestHandoffAction = (): void | Promise<void> => {
    if (!props.onRequestHandoff) return undefined
    return void runHandoffAction('handoff_to_lead', () => props.onRequestHandoff?.())
  }

  const reconnectHandoffAction = (): void | Promise<void> => {
    if (props.onReconnectHandoff) return props.onReconnectHandoff()
    if (!props.model) return undefined
    return void attach()
  }

  const deriveHandoffView = (): DirectSessionHandoffView | undefined => {
    if (props.handoffView) return props.handoffView
    const supply = props.handoff
    if (!supply) return undefined
    const availability = transcript().availability.status
    // The evidence strip and the approval state read the window the thread displays, which
    // the stream and history loads update, not the snapshot the conversation was built from.
    const displayed = transcript()
    return deriveDirectSessionHandoff(
      deriveHandoffInputFromConversation({
        conversation: {
          ...conversation(),
          events: transcriptFacts.handoffEvents(displayed.events),
          retention: displayed.retention,
        },
        connected: connected(),
        generationCurrent:
          availability !== 'stale_generation' && availability !== 'resync_required',
        harnessRuns: supply.harnessRuns,
        awaitingApproval: props.awaitingApproval,
        mode: supply.mode,
        leadTurn: supply.leadTurn,
        leadAgent: supply.leadAgent,
        leadChannelId: supply.leadChannelId,
        childJobs: supply.childJobs,
        jobCancelWired: supply.jobCancelWired,
        childCancelWired: props.onCancelChild !== undefined,
        childObservations: supply.childObservations,
      })
    )
  }

  // Re-derived for every drawn frame and keystroke; the parts that read the same keep their
  // objects, so the handoff section's child rows and the command chips (keyed by object) are
  // not rebuilt, and the composer's context figures are not redrawn.
  const suppliedHandoffView = createMemo<DirectSessionHandoffView | undefined>((previous) =>
    keepEqual(previous, deriveHandoffView())
  )
  const suggestions = createMemo<readonly ChatCommandSuggestion[]>((previous) =>
    keepEqual(previous, transcriptFacts.commandSuggestions(transcript().events, generation()))
  )
  const usage = createMemo<ChatUsageFigures | undefined>((previous) =>
    keepEqual(previous, transcriptFacts.usage(transcript().events, generation(), props.usageModel))
  )
  const queueVersion = createMemo(() =>
    transcriptFacts.queueVersion(transcript().events, sessionId(), generation())
  )

  const changeDraft: ChatDraftChange | undefined =
    props.onDraftChange ??
    (props.model?.setDraftIfCurrent
      ? (draft, identity, expectedRevision) => {
          props.model?.setDraftIfCurrent?.(
            identity.runtimeSessionId,
            identity.generation,
            draft,
            expectedRevision
          )
        }
      : undefined)

  const streamLabel = () =>
    streamState() === 'connecting'
      ? 'Connecting'
      : connected()
        ? endedRun()
          ? 'Ended'
          : 'Live'
        : 'Disconnected'

  // Keys name this chat pane, so two panes never replace each other's toasts.
  const noticeKey = createUniqueId()
  createChatTranscriptNoticeToasts(
    {
      get transcript() {
        return transcript()
      },
      get projection() {
        return projection()
      },
      get historyFailed() {
        return history().failed
      },
      get onJumpToTerminal() {
        return props.onJumpToTerminal
      },
      get generationMoving() {
        return agentActions.moving() || followingGeneration() !== undefined
      },
    },
    `chat-transcript-${noticeKey}`
  )
  // Reconnect notices are toasts that leave on their own: a toast that stayed would sit over
  // Send, and Reconnect transcript in the header stays for as long as the condition holds.
  const transcriptGap = () => transcript()?.availability.status === 'resync_required'
  const reconnectWarning = () =>
    streamError() ??
    (needsReconnect() && !transcriptGap() && followingGeneration() === undefined
      ? 'Transcript needs a fresh runtime event window.'
      : undefined)
  createNoticeToast(
    () => (transcriptGap() ? 'Transcript has a gap. Reconnect to recover it.' : undefined),
    { key: `chat-transcript-gap-${noticeKey}`, tone: 'error', persistent: false }
  )
  createConditionToast(
    () => {
      const warning = reconnectWarning()
      return warning ? { title: warning } : undefined
    },
    { key: `chat-transcript-reconnect-${noticeKey}`, tone: 'warning' }
  )
  createConditionToast(
    () => {
      const run = endedRun()
      if (run)
        return {
          title: "This session's harness has ended.",
          description: handoffError() ?? restartError() ?? run.detail,
        }
      const message = handoffError()
      if (!message) return undefined
      return runsInTerminal() && !wrapsTerminal()
        ? { title: 'This session runs in the terminal.', description: message }
        : { title: 'The conversation stayed in chat.', description: message }
    },
    { key: `chat-session-state-${noticeKey}`, tone: 'warning' }
  )

  // Reconnect transcript and Start again go once they have worked: the message box, or what is left
  // of the header, takes their focus.
  let chat: HTMLElement | undefined
  const place = createFocusKeeper(() =>
    (
      chat?.querySelector<HTMLElement>('[data-chat-composer] textarea:not(:disabled)') ??
      chat?.querySelector('button')
    )?.focus()
  )
  // The handoff's own actions pause while one runs, and one that stays off passes its focus on.
  createEffect(
    () => ({
      working: handoffAction().status === 'busy' || Boolean(props.childCancelPending?.length),
      changed: [streamError(), needsReconnect(), endedRun(), canRestart(), suppliedHandoffView()],
    }),
    ({ working }) => place.settle(working)
  )

  return (
    <Chat
      ref={(element: HTMLElement) => {
        chat = element
        place.watch(element)
      }}
      data-dev-chat=""
      aria-label={`Conversation ${conversation().title}`}
      header={
        <>
          <ChatHeader
            title={<span data-chat-title="">{conversation().title}</span>}
            subtitle={agentActions.subtitle()}
            status={
              <StatusChip
                data-chat-status=""
                role="status"
                tone={
                  streamState() === 'connecting'
                    ? 'pending'
                    : connected()
                      ? endedRun()
                        ? 'neutral'
                        : 'success'
                      : 'warning'
                }
                label={streamLabel()}
              />
            }
            actions={
              <>
                <Show when={streamError() || needsReconnect()}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void attach()}
                    disabled={!props.model}
                  >
                    Reconnect transcript
                  </Button>
                </Show>
                <Show when={endedRun() && canRestart()}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={handingOff()}
                    // Not disabled by its own press, which would drop the focus it holds.
                    aria-disabled={restarting() ? 'true' : undefined}
                    onClick={() => void restart()}
                  >
                    <Show when={restarting()}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    Start again
                  </Button>
                </Show>
                <Show when={wrapsTerminal() || runsInTerminal() || endedRun()?.terminal}>
                  <Show when={props.onJumpToTerminal}>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-chat-show-terminal=""
                      onClick={() => props.onJumpToTerminal?.()}
                    >
                      Show Agent TUI
                    </Button>
                  </Show>
                </Show>
                <Show when={canContinueInCli()}>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-chat-continue-in-cli=""
                    disabled={handingOff() || restarting()}
                    onClick={() => void continueInCli()}
                  >
                    <Show when={handingOff()}>
                      <Spinner size="inline" label={false} />
                    </Show>
                    Continue in CLI
                  </Button>
                </Show>
                {agentActions.header()}
              </>
            }
          />
          {/* The handoff controls are a panel of the conversation, under its header. */}
          <Show when={suppliedHandoffView()}>
            {(view) => (
              <HandoffLiveSection
                view={view()}
                onLeadStop={props.onLeadStop ? leadStopAction : undefined}
                onSessionStop={props.onSessionStop ?? (props.model ? sessionStopAction : undefined)}
                onJobCancel={props.onJobCancel}
                onOpenChild={props.onOpenChild}
                childOpening={props.childOpening}
                openableChildIds={props.openableChildIds}
                onCancelChild={props.onCancelChild}
                childCancelPending={props.childCancelPending}
                childCancelNotice={props.childCancelNotice}
                onRequestHandoff={props.onRequestHandoff ? requestHandoffAction : undefined}
                onRefreshLead={props.onRefreshLead}
                onReconnect={
                  props.onReconnectHandoff ?? (props.model ? reconnectHandoffAction : undefined)
                }
                leadUnwiredReason="Stopping the lead isn't available here."
                actionState={handoffAction}
              />
            )}
          </Show>
        </>
      }
      composer={
        <For each={[`${sessionId()}:${generation()}`]}>
          {() => {
            // Each session's bindings are made once, from the session as it is now: the list is
            // keyed on the session, so a new one makes new bindings.
            const identity = untrack(() => ({
              runtimeSessionId: sessionId(),
              generation: generation(),
            }))
            const queuePort = untrack(() => props.followUps ?? props.model?.followUps)
            const followUps = queuePort
              ? createFollowUpsBinding({ port: queuePort, identity })
              : undefined
            // A prompt-free `queue.updated` event in the displayed window says the host's queue
            // changed; the binding re-reads when its version is newer than the one shown.
            createEffect(queueVersion, (version) => {
              if (version !== undefined) followUps?.observeVersion(version)
            })
            // adea#451: what a steer would do is the host's answer, read again as the turn moves.
            const steerPort = untrack(() => props.steer ?? props.model?.steer)
            const steer = steerPort
              ? createSteerBinding({
                  port: steerPort,
                  identity,
                  sendNextTurn: (text) => send(text),
                })
              : undefined
            createEffect(activeTurn, () => steer?.refresh())
            const attachmentPort = untrack(() => props.attachments ?? props.model?.attachments)
            const attachments = attachmentPort
              ? createAttachmentsBinding({ port: attachmentPort, identity })
              : undefined
            currentAttachments = attachments
            onCleanup(() => {
              if (currentAttachments === attachments) currentAttachments = undefined
            })
            const canSend = () => props.onSend !== undefined || props.model !== undefined
            return (
              <>
                <Show when={suggestions().length > 0}>
                  <Suggestions
                    data-chat-command-suggestions=""
                    label="Commands the assistant offers"
                    layout="scroll"
                    onSelect={canSend() ? (text) => void send(text) : undefined}
                    disabledReason={
                      !canSend()
                        ? 'Sending is not connected here.'
                        : !connected()
                          ? 'Reconnect to send a command.'
                          : conversation().archived
                            ? 'This conversation is archived.'
                            : undefined
                    }
                  >
                    <For each={suggestions()}>
                      {(suggestion) => <Suggestion text={suggestion.text} />}
                    </For>
                  </Suggestions>
                </Show>
                <ChatComposer
                  followUps={wrapsTerminal() ? undefined : followUps}
                  attachments={wrapsTerminal() ? undefined : attachments}
                  conversation={conversation()}
                  usage={usage()}
                  authority={props.authority}
                  connected={connected()}
                  awaitingApproval={props.awaitingApproval}
                  runsInTerminal={runsInTerminal() && !wrapsTerminal()}
                  drivesTerminal={wrapsTerminal()}
                  sessionControls={wrapsTerminal() ? liveModelControls() : undefined}
                  restartsOnSend={restartLaunch() !== undefined}
                  busy={activeTurn()}
                  onSend={wrapsTerminal() || props.onSend || props.model ? send : undefined}
                  // Steer goes through the host's steer authority, never typed into a terminal.
                  steer={steer}
                  onSteer={wrapsTerminal() ? undefined : props.onSteer}
                  onStop={wrapsTerminal() || props.onStop || props.model ? stop : undefined}
                  onDraftChange={changeDraft}
                  decisionRequest={props.decisionRequest}
                  decisionConsumer={props.decisionConsumer}
                  customization={props.customization}
                  dictation={props.dictation}
                  createPasteBlockId={() =>
                    props.model?.createPasteBlockId?.(
                      conversation().runtimeSessionId,
                      conversation().generation
                    ) ?? `chat-paste-${++fallbackPasteBlockId}`
                  }
                  draftRevision={
                    props.draftRevision ??
                    props.model?.draftRevision?.(conversation().runtimeSessionId)
                  }
                />
              </>
            )
          }}
        </For>
      }
    >
      <For each={[`${sessionId()}:${generation()}`]}>
        {(scopeKey) => {
          // Made once per session, from the session as it is now (the list is keyed on it).
          const readingIdentity = untrack(() => ({
            runtimeSessionId: conversation().runtimeSessionId,
            generation: conversation().generation,
          }))
          const restorePort = untrack(
            () => props.checkpointRestore ?? props.model?.checkpointRestore
          )
          const restorer = restorePort
            ? createCheckpointRestorer({ port: restorePort, identity: readingIdentity })
            : undefined
          onCleanup(() => restorer?.dispose())
          const restoreCheckpoint = restorer
            ? bindCheckpointRestore({
                restorer,
                identity: readingIdentity,
                current: () => ({
                  runtimeSessionId: conversation().runtimeSessionId,
                  generation: conversation().generation,
                }),
                onRestored: (restored) => props.onCheckpointRestored?.(restored),
              })
            : undefined
          return (
            <Show
              when={!wrapsTerminal() || followsLog()}
              fallback={
                <>
                  <TuiTranscript
                    resetKey={scopeKey}
                    turns={tui.turns()}
                    agentMark={agentMark()}
                    onPress={tui.press}
                    onResend={(turnId) => void tui.resend(turnId)}
                  />
                  {/* Switch agent and Compare open over a chat that reads its agent's screen too:
                      mounted only beside the structured transcript, Compare did nothing in a
                      terminal session whose agent log had no turns yet (omarchy, Dec 18). */}
                  {agentActions.dialogs()}
                </>
              }
            >
              <ChatTranscript
                events={transcript().events}
                resetKey={scopeKey}
                projection={projection()}
                transcript={transcript()}
                replyPaintTarget={replyPaintTarget()}
                onReplyPainted={rendererFirstReply.painted}
                running={followsLog() ? logTurnOpen() && !cliQuestion() : responding()}
                agentMark={agentMark()}
                askedOnScreen={cliQuestion() !== undefined}
                detail={detail()}
                awaitingApproval={props.awaitingApproval || runAwaitingApproval()}
                onResolveApproval={resolveApproval()}
                onResolveQuestion={props.onResolveQuestion}
                onAnswerQuestion={answerQuestion()}
                onForkFromTurn={agentActions.available() ? agentActions.forkFromTurn : undefined}
                onRestoreCheckpoint={
                  restoreCheckpoint
                    ? (checkpoint) => restoreCheckpoint(checkpoint.checkpointEventId)
                    : undefined
                }
                hasOlder={history().hasOlder}
                loadingOlder={history().loading}
                onLoadOlder={historyControl.load}
                readingPosition={props.readingPosition}
                onReadingPositionChange={(position) =>
                  props.onReadingPositionChange?.(readingIdentity, position)
                }
              />
              <Show when={cliQuestion()}>
                {(screen) => <TuiPromptPanel screen={screen()} onPress={tui.press} />}
              </Show>
              {agentActions.dialogs()}
            </Show>
          )
        }}
      </For>
    </Chat>
  )
}

type ConditionNotice = Readonly<{ title: string; description?: string | undefined }>

/** Toasts `notice` each time its words change and takes the toast down when it clears. */
function createConditionToast(
  notice: () => ConditionNotice | undefined,
  options: Readonly<{ key: string; tone: NotifyTone }>
): void {
  const words = createMemo(() => {
    const current = notice()
    return current ? JSON.stringify([current.title, current.description ?? '']) : undefined
  })
  createEffect(words, (current) => {
    if (!current) return dismissNotice(options.key)
    const [title, description] = JSON.parse(current) as [string, string]
    notify(options.tone, title, {
      key: options.key,
      ...(description ? { description } : {}),
    })
  })
  // A chat's conditions are its session's: they go with the chat, never onto the next session's.
  onCleanup(() => dismissNotice(options.key))
}
