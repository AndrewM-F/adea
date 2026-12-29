import {
  chatDraftScopeKey,
  ChatView,
  createFirstRunRuntimePort,
  FirstRunOnboarding,
  handoffTurnNeedsRefresh,
  keepLaunchText,
  launchText,
  resolveHandoffSessionAuthority,
} from '@adea-ai/dev-view/chat'
import type {
  AgentChoices,
  ChatConversation,
  ChatConversationModel,
  FirstRunFacts,
  HandoffLeadAgent,
  HandoffLeadTurn,
  TerminalHandoff,
} from '@adea-ai/dev-view/chat'
import {
  applyLeadTurnCancelReceipt,
  confirmHandoffEffect,
  createOrderedScope,
  isHandoffConflictError,
  leadTurnCanCancel,
  requestLeadHandoff,
  resolveLeadHandoffSupply,
  sendHandoffEffect,
} from '../lib/lead-handoff-supply'
import { createLeadStatusPoll } from '../lib/lead-handoff-poll'
import { subscribeThreadTitleStyle } from '@adea-ai/dev-view/chat/model/thread-title'
import { createLeadChildSupply } from '../lib/lead-child-supply'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevSessionChatTarget } from '@adea-ai/dev-view'
import type { DictationSource } from '@adea-ai/dev-view/dictation'
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { RemoteRuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import { openRemoteChild } from '../lib/remote-child-presentation'
import { remoteChildAvailable } from '../lib/remote-child-availability'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { createEffect, createMemo, createSignal, flush, onCleanup, Show, untrack } from 'solid-js'
import { type JSX } from '@solidjs/web'

import { AlertCircle } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Empty, EmptyContent, EmptyDescription, EmptyMedia } from '@adea-ai/ui/components/ui/empty'
import '@adea-ai/app-ui/dev-view.css'
import { createNoticeToast } from '@adea-ai/app-ui/lib/notify'

import {
  createDesktopChatLifecycleFence,
  createDesktopChatDraftChangeHandler,
  createFirstRunConversationHandler,
  type DesktopChatModelHost,
} from '../lib/desktop-chat-host'
import {
  deviceLeadAgent,
  resolveDesktopFirstRun,
  type DesktopFirstRunWorktree,
} from '../lib/desktop-first-run-chat'
import { readCostLatencyPreference } from '@adea-ai/workspace-ui/cost-latency-preference'
import { leadChildCancelMessage } from '@adea-ai/workspace-ui/lead-child-jobs-state'
import {
  launchSelectionMemory,
  rememberLaunchEffort,
  rememberedLaunchEffort,
  rememberLaunchSelection,
} from '@adea-ai/workspace-ui/launch-selection-memory'
import {
  createDevLaunchDecision,
  deviceLaunchChoice,
  readInstallations,
  effectiveLaunchFamily,
  ignoresLaunchModel,
  launchCustomization,
  launchSelectionWithEffort,
  rememberedLaunchSelection,
  readLaunchFacts,
  type LaunchFacts,
  type LaunchInstallation,
  type LaunchSelection,
  agentChoicesFromFacts,
} from '../lib/dev-launch-decision'
import { chatSessionNeedsLaunch, DevSessionLaunch, liveHarnessOffer } from './dev-session-launch'
import { RemoteChildSummary } from './remote-child-dev-view'

type WorktreePage = Readonly<{ items: readonly DesktopFirstRunWorktree[] }>

/** What Dev view's chat surfaces read from the desktop host. */
export type { DevSessionChatTarget }

export type DevSessionChatHost = Readonly<{
  client: AgentHqApiClient
  runtime: DevRuntimeService
  modelHost: DesktopChatModelHost
  onOpenRemoteDev?(selection: { scope: Scope; intentId: string; delegationId: string }): void
  onSignIn(): void | Promise<void>
  temporary: boolean
  workspaceId: string
  /** Makes a Chat UI composer's dictation (the shared microphone button). */
  dictation?: () => DictationSource
}>

/** How long a chat waits for its session to attach before offering Retry. */
const CHAT_ATTACH_DEADLINE_MS = 20_000
const CHAT_ATTACH_TIMEOUT_MESSAGE =
  'This conversation is taking too long to open. Retry, or show the session as a terminal.'

/** The longest the launch screen stays over a started agent whose chat takes no text yet. */
const LAUNCH_HOLD_MS = 15_000

/**
 * One Dev session shown as chat: the RuntimeSession's structured transcript
 * and composer, with the workspace lead's handoff, stop and child sessions
 * (#1177). Dev view mounts it in place of the session's primary terminal.
 */
export function DevSessionChat(
  props: DevSessionChatHost &
    Readonly<{
      target: DevSessionChatTarget
      /** Flips this session back to its terminal. */
      onShowTerminal(): void
      /** A Resolve & launch started a new session in this worktree; the host shows it. */
      onLaunched?(conversation: ChatConversation): void
    }>
): JSX.Element {
  const [conversation, setConversation] = createSignal<ChatConversation>()
  const [model, setModel] = createSignal<ChatConversationModel>()
  const lifecycle = createDesktopChatLifecycleFence()
  const [attachmentError, setAttachmentError] = createSignal('')
  const [retry, setRetry] = createSignal(0)
  const [remoteSession, setRemoteSession] = createSignal<RemoteRuntimeSession>()
  const [remoteOpening, setRemoteOpening] = createSignal(false)
  const [openableChildIds, setOpenableChildIds] = createSignal<readonly string[]>([])
  const [remoteError, setRemoteError] = createSignal('')
  createNoticeToast(remoteError, { key: 'dev-session-remote-child-error' })
  let remoteRequest = 0

  // Resolve & launch (#558): the machine's harnesses, the workspace agent and the stored model are
  // read only when a launch is asked for. Reading a session starts and reads nothing else.
  const [launchFacts, setLaunchFacts] = createSignal<LaunchFacts>()
  const [launchSelection, setLaunchSelection] = createSignal<LaunchSelection>({})
  // Chat UI over a running TUI shows the session's model and reasoning level: this machine's
  // installations, read once for this target the first time a live session asks for its harness.
  const [liveInstallations, setLiveInstallations] = createSignal<readonly LaunchInstallation[]>()
  let installationsRead: Promise<void> | undefined
  createEffect(
    () => props.target,
    () => {
      setLaunchFacts(undefined)
      setLaunchSelection({})
      setLiveInstallations(undefined)
      installationsRead = undefined
    }
  )
  const harnessOffer = (installationId: string) => {
    const installations = launchFacts()?.installations ?? liveInstallations()
    if (!installations) {
      const current = untrack(conversation)
      if (current && !installationsRead) {
        const pending: Promise<void> = readInstallations(props.runtime, current.scope).then(
          (installed) => {
            if (installationsRead === pending) setLiveInstallations(installed)
          },
          () => {
            // Asked again by the next live session that needs it.
            if (installationsRead === pending) installationsRead = undefined
          }
        )
        installationsRead = pending
      }
      return undefined
    }
    const installation = installations.find((entry) => entry.id === installationId)
    return installation ? liveHarnessOffer(installation) : undefined
  }

  // Each target owns its async attach; a newer target, retry or unmount
  // rejects the older response without opening a transcript.
  createEffect(
    () => ({ target: props.target, modelHost: props.modelHost, retry: retry() }),
    ({ target, modelHost }) => {
      const request = lifecycle.begin()
      setConversation(undefined)
      setAttachmentError('')
      const next = modelHost.get(target.scope)
      setModel(next)
      // The attach reads the project list and pages the session list through the host, and that
      // channel has no deadline of its own: a request the host never answers left the pane on
      // "Opening conversation…" for good. Past the deadline it says so and offers Retry.
      let deadline: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<never>((_, reject) => {
        deadline = setTimeout(
          () => reject(new Error(CHAT_ATTACH_TIMEOUT_MESSAGE)),
          CHAT_ATTACH_DEADLINE_MS
        )
      })
      void Promise.race([next.attach(target.runtimeSessionId), timedOut])
        .finally(() => clearTimeout(deadline))
        .then((attached) => {
          if (!lifecycle.isCurrent(request)) return
          if (
            attached.runtimeSessionId !== target.runtimeSessionId ||
            attached.projectId !== target.projectId ||
            !sameScope(attached.scope, target.scope)
          ) {
            setAttachmentError(
              'This session has no chat transcript. Show it as a terminal instead.'
            )
            return
          }
          next.switchTo(attached.runtimeSessionId)
          // The unsent draft typed for this session in another ADEA window (adea#404).
          setConversation(modelHost.restoreDraft(target.scope, attached))
        })
        .catch((error: unknown) => {
          // A failed read (the runtime is restarting or unreachable) is not a session without a
          // transcript: say it could not open, so Retry reads as the way forward.
          if (lifecycle.isCurrent(request))
            setAttachmentError(
              error instanceof Error && error.message === CHAT_ATTACH_TIMEOUT_MESSAGE
                ? error.message
                : 'This conversation could not be opened. Retry, or show the session as a terminal.'
            )
        })
      return () => clearTimeout(deadline)
    }
  )
  onCleanup(() => lifecycle.invalidate())
  // Dev view starts a new session's agent by itself, often while the first message is still being
  // written. The launch screen then stays, with the chat drawn unseen behind it, until the chat's
  // composer takes text: the text and the keys move over together. An agent chat does not follow
  // takes the pane with its terminal instead, and Dev view hands it the text there.
  let surface: HTMLDivElement | undefined
  const chatInput = () =>
    surface?.querySelector<HTMLTextAreaElement>('[data-chat-composer] textarea:not(:disabled)')
  /** The session whose launch screen is up, until its chat or its own launch takes over. */
  const [launchingId, setLaunchingId] = createSignal<string>()
  const launchHeld = createMemo(() => {
    const active = conversation()
    return (
      active !== undefined &&
      !active.archived &&
      !chatSessionNeedsLaunch(active) &&
      launchingId() === active.runtimeSessionId
    )
  })
  createEffect(conversation, (active) => {
    if (!active) return
    if (chatSessionNeedsLaunch(active) || launchText(active.runtimeSessionId) !== '')
      setLaunchingId(active.runtimeSessionId)
  })
  /** Moves what was typed for the first message into the chat's composer. */
  const takeLaunchText = () => {
    const active = untrack(conversation)
    const text = active ? launchText(active.runtimeSessionId) : ''
    if (!active || text === '') return
    const next = untrack(() => props.modelHost).setDraft(
      untrack(() => props.target).scope,
      {
        runtimeSessionId: active.runtimeSessionId,
        generation: active.generation,
        scopeKey: chatDraftScopeKey(active.scope),
      },
      active.draft ? `${active.draft}\n${text}` : text
    )
    if (!next) return
    keepLaunchText(active.runtimeSessionId, '')
    setConversation(next)
  }
  let refreshLaunchHold: (() => void) | undefined
  createEffect(
    () => props.target.followsAgent,
    () => refreshLaunchHold?.()
  )
  createEffect(launchHeld, (held) => {
    if (!held) return
    const since = Date.now()
    let finished = false
    let observer: MutationObserver | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const finish = (force: boolean) => {
      if (finished) return
      const ready = untrack(() => props.target).followsAgent !== false && chatInput()
      if (!ready && !force && Date.now() - since < LAUNCH_HOLD_MS) return
      finished = true
      observer?.disconnect()
      if (deadline !== undefined) clearTimeout(deadline)
      const typing = document.activeElement?.closest('[data-dev-session-launch]') != null
      takeLaunchText()
      setLaunchingId(undefined)
      flush()
      const input = typing ? chatInput() : undefined
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }
    refreshLaunchHold = () => finish(false)
    if (surface && typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => finish(false))
      observer.observe(surface, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled'],
      })
    }
    deadline = setTimeout(() => finish(true), Math.max(0, LAUNCH_HOLD_MS - (Date.now() - since)))
    finish(false)
    return () => {
      finished = true
      observer?.disconnect()
      if (deadline !== undefined) clearTimeout(deadline)
      refreshLaunchHold = undefined
    }
  })
  // Another window of this session changed its unsent draft: show it here too (adea#404).
  createEffect(
    () => props.modelHost,
    (modelHost) =>
      modelHost.subscribeDrafts((runtimeSessionId) => {
        const active = untrack(conversation)
        const current = untrack(model)
        if (!active || !current || active.runtimeSessionId !== runtimeSessionId) return
        setConversation(current.switchTo(runtimeSessionId))
      })
  )

  // The naming style is chosen in Settings > Agents. A conversation that is already open takes the
  // new name at once instead of keeping the one it was attached with.
  onCleanup(
    subscribeThreadTitleStyle(() => {
      const active = untrack(conversation)
      const current = untrack(model)
      if (!active || !current) return
      const fresh = current
        .project()
        .conversations.find((item) => item.runtimeSessionId === active.runtimeSessionId)
      if (fresh && fresh.title !== active.title) setConversation({ ...active, title: fresh.title })
    })
  )

  // Workspace-lead handoff supply (#1177): resolved from canonical
  // services for the active conversation's workspace — the designated
  // lead agent, its direct channel turn, and the canonical cancel path.
  // Keyed on workspace+session+task identity (not object identity) so
  // draft edits and same-session refreshes never refetch; the monotonic
  // epoch orders overlapping resolutions and cancels so an older response
  // can never overwrite newer facts for the same session. A late
  // resolution for a superseded selection is dropped by the lifecycle
  // fence first.
  const [leadSupply, setLeadSupply] = createSignal<{
    turn?: HandoffLeadTurn
    agent?: HandoffLeadAgent
    channelId?: string
  }>({})
  const leadScope = createOrderedScope()
  let lastLeadKey = ''
  const applyLeadResolution = (
    resolution: Awaited<ReturnType<typeof resolveLeadHandoffSupply>>
  ): void => {
    if (resolution.status !== 'resolved') {
      setLeadSupply(resolution.leadAgent ? { agent: resolution.leadAgent } : {})
      return
    }
    setLeadSupply({
      turn: resolution.leadTurn,
      agent: resolution.leadAgent,
      channelId: resolution.channelId,
    })
  }
  const resolveLeadSupply = (
    force: boolean,
    activeConversation = conversation(),
    client = props.client
  ): void => {
    if (!activeConversation) return
    const workspaceId = activeConversation.scope.workspaceId
    const sessionId = activeConversation.runtimeSessionId
    const taskId = activeConversation.taskId
    const key = `${workspaceId}${sessionId}${taskId ?? ''}`
    if (!force && key === lastLeadKey) return
    lastLeadKey = key
    const request = lifecycle.current()
    const epoch = leadScope.begin()
    setLeadSupply({})
    void resolveLeadHandoffSupply(client, workspaceId, taskId, {
      runtimeSessionId: sessionId,
    }).then((resolution) => {
      if (!lifecycle.isCurrent(request)) return
      if (!leadScope.isCurrent(epoch)) return
      if (conversation()?.runtimeSessionId !== sessionId) return
      applyLeadResolution(resolution)
    })
  }
  createEffect(
    () => ({ activeConversation: conversation(), client: props.client }),
    ({ activeConversation, client }) => {
      resolveLeadSupply(false, activeConversation, client)
    }
  )

  // Lead-status polling (#1177): while an unsettled turn is observed —
  // awaiting admission, dispatching, or live — re-read on the shared 30s
  // visible-only cadence so the surface converges without a manual check.
  // Terminal turns stop the poll; hidden windows and offline browsers
  // issue no reads; reconnects re-read once. Overlaps stay safe: supply
  // application is epoch-guarded, so a late poll commits nothing.
  createLeadStatusPoll(
    () => resolveLeadSupply(true),
    () => handoffTurnNeedsRefresh(leadSupply().turn?.state)
  )

  // The child may finish after its lead. Keep its retained observation separate
  // from the lead status and from canonical timeline publication, and re-read it
  // on reconnect even when the lead itself is terminal.
  const childObservations = createLeadChildSupply(
    () => props.client,
    () => {
      const active = conversation()
      const turn = leadSupply().turn
      return active && turn
        ? {
            workspaceId: active.scope.workspaceId,
            runtimeSessionId: active.runtimeSessionId,
            intentId: turn.intentId,
            dispatchId: turn.dispatchId,
          }
        : undefined
    },
    lifecycle
  )

  // Cancel job on one child (#1177): the same lead-turn child cancel command the Agent view's
  // child-job rows send. Only that child stops; the lead and its other jobs keep running. The
  // control plane decides, and the children read is re-read straight after so the row shows it.
  const [childCancelPending, setChildCancelPending] = createSignal<readonly string[]>([])
  const [childCancelNotice, setChildCancelNotice] = createSignal<string>()
  createEffect(
    () => [conversation()?.runtimeSessionId, leadSupply().turn?.intentId],
    () => {
      setChildCancelPending([])
      setChildCancelNotice(undefined)
    }
  )
  const cancelChild = async (delegationId: string, role: string): Promise<void> => {
    const active = conversation()
    const turn = leadSupply().turn
    if (!active || !turn || childCancelPending().includes(delegationId)) return
    const request = lifecycle.current()
    const intentId = turn.intentId
    const current = () => lifecycle.isCurrent(request) && leadSupply().turn?.intentId === intentId
    setChildCancelPending([...childCancelPending(), delegationId])
    setChildCancelNotice(undefined)
    try {
      const response = await props.client.cancelLeadTurnChild(
        active.scope.workspaceId,
        intentId,
        delegationId
      )
      if (current()) setChildCancelNotice(leadChildCancelMessage(role, response.childCancel))
    } catch {
      if (current()) setChildCancelNotice(leadChildCancelMessage(role, 'request_failed'))
    } finally {
      if (current()) {
        setChildCancelPending(childCancelPending().filter((id) => id !== delegationId))
        childObservations.refresh()
      }
    }
  }

  // The product read is an affordance check only. The host independently
  // rechecks authority and the current owner when the person opens the child.
  createEffect(
    () => ({
      active: conversation(),
      turn: leadSupply().turn,
      observed: childObservations(),
      client: props.client,
    }),
    ({ active, turn, observed, client }) => {
      const request = lifecycle.current()
      let current = true
      setOpenableChildIds([])
      const cleanup = () => {
        current = false
      }
      if (!active || !turn?.dispatchId || observed?.availability !== 'available') return cleanup
      const workspaceId = active.scope.workspaceId
      const intentId = turn.intentId
      const dispatchId = turn.dispatchId
      const children = observed.children.slice(0, 16)
      void Promise.all(
        children.map(async (child) =>
          (await remoteChildAvailable(client, {
            workspaceId,
            intentId,
            dispatchId,
            delegationId: child.delegationId,
          }))
            ? child.delegationId
            : undefined
        )
      ).then((ids) => {
        if (current && lifecycle.isCurrent(request))
          setOpenableChildIds(ids.filter((id): id is string => id !== undefined))
      })
      return cleanup
    }
  )

  // A view is scoped to the selected local conversation and lead. Navigating away
  // invalidates in-flight requests; reopening always asks the host to reauthorize.
  createEffect(
    () => [conversation()?.runtimeSessionId, leadSupply().turn?.intentId],
    () => {
      remoteRequest++
      setRemoteSession(undefined)
      setRemoteOpening(false)
      setRemoteError('')
    }
  )
  onCleanup(() => {
    remoteRequest++
  })
  const openChild = async (delegationId: string): Promise<void> => {
    const active = conversation()
    const turn = leadSupply().turn
    if (!active || !turn || remoteOpening()) return
    const token = ++remoteRequest
    const request = lifecycle.current()
    setRemoteOpening(true)
    setRemoteError('')
    try {
      const session = await openRemoteChild(props.runtime, active.scope, {
        intentId: turn.intentId,
        delegationId,
      })
      if (token !== remoteRequest || !lifecycle.isCurrent(request)) return
      setRemoteSession(session)
    } catch {
      if (token === remoteRequest && lifecycle.isCurrent(request))
        setRemoteError('This child session is unavailable or access has changed. Try again.')
    } finally {
      if (token === remoteRequest && lifecycle.isCurrent(request)) setRemoteOpening(false)
    }
  }

  // Explicit handoff request (#1177): first the session authority gate
  // (existence, scope, task binding, liveness, ACTUAL current generation,
  // control permission — all read from the host record, never claimed),
  // then admission with the authority-returned triple, receipt
  // verification, and an exact-intent refresh — never task-wide
  // re-resolution. Unknown-outcome retries recover the retained intent
  // server-side, so no client-held request identity can be evicted or
  // lost on reload.
  const requestWorkspaceHandoff = async (): Promise<void> => {
    const supply = leadSupply()
    const activeConversation = conversation()
    const channelId = supply.channelId
    const taskId = activeConversation?.taskId
    if (!activeConversation || !channelId || !taskId)
      throw new Error('Handoff request unavailable.')
    const workspaceId = activeConversation.scope.workspaceId
    const sessionId = activeConversation.runtimeSessionId
    const request = lifecycle.current()
    const epoch = leadScope.begin()
    const authority = await resolveHandoffSessionAuthority(
      props.runtime,
      activeConversation.scope,
      {
        runtimeSessionId: sessionId,
        taskId,
        observedGeneration: activeConversation.generation,
      }
    )
    if (!lifecycle.isCurrent(request)) return
    if (!leadScope.isCurrent(epoch)) return
    if (conversation()?.runtimeSessionId !== sessionId) return
    const confirmation = await sendHandoffEffect(() =>
      requestLeadHandoff(props.client, {
        workspaceId,
        channelId,
        runtimeSessionId: authority.runtimeSessionId,
        taskId: authority.taskId,
        expectedGeneration: authority.generation,
      })
    )
    if (!lifecycle.isCurrent(request)) return
    if (!leadScope.isCurrent(epoch)) return
    if (conversation()?.runtimeSessionId !== sessionId) return
    // The confirmation is used, not discarded: re-read the exact retained
    // intent so the surface binds to it rather than to a task-wide latest.
    const status = await confirmHandoffEffect(() =>
      props.client.getLeadTurnStatus(workspaceId, confirmation.intentId)
    )
    if (!lifecycle.isCurrent(request)) return
    if (!leadScope.isCurrent(epoch)) return
    if (conversation()?.runtimeSessionId !== sessionId) return
    const observed = status.leadTurn
    if (observed.handoffTarget?.runtimeSessionId !== sessionId)
      throw new Error('Lead admission returned another target.')
    const agentId = supply.turn?.agentId ?? leadSupply().agent?.id
    if (!agentId) throw new Error('Handoff request unavailable.')
    setLeadSupply((previous) => ({
      ...previous,
      turn: {
        intentId: observed.intentId,
        agentId,
        ...(observed.dispatchId !== undefined ? { dispatchId: observed.dispatchId } : {}),
        state: observed.state,
        canCancel: leadTurnCanCancel(observed.state),
        ...(observed.handoffTarget !== undefined
          ? {
              handoffTarget: {
                runtimeSessionId: observed.handoffTarget.runtimeSessionId,
                ...(observed.handoffTarget.taskId !== undefined
                  ? { taskId: observed.handoffTarget.taskId }
                  : {}),
                observedGeneration: observed.handoffTarget.observedGeneration,
              },
            }
          : {}),
      },
    }))
  }

  const cancelWorkspaceLead = async (): Promise<void> => {
    const supply = leadSupply()
    const turn = supply.turn
    const activeConversation = conversation()
    if (!turn || !activeConversation) return
    const workspaceId = activeConversation.scope.workspaceId
    const request = lifecycle.current()
    // The cancel is newer than any in-flight read: advance the epoch so a
    // late resolution cannot overwrite the receipt applied below.
    const epoch = leadScope.begin()
    const response = await sendHandoffEffect(() =>
      props.client.cancelLeadTurn(workspaceId, turn.intentId)
    )
    if (!lifecycle.isCurrent(request)) return
    if (!leadScope.isCurrent(epoch)) return
    if (conversation()?.runtimeSessionId !== activeConversation.runtimeSessionId) return
    // Refresh local facts from the canonical cancel receipt instead of
    // refetching: the response carries the turn's terminal state.
    const next = response.leadTurn
    setLeadSupply((previous) => ({
      ...previous,
      turn: applyLeadTurnCancelReceipt(turn, next),
    }))
  }

  // One decision per conversation identity: draft edits must not replace it mid-launch.
  const launchKey = createMemo(() => {
    const current = conversation()
    return current
      ? [
          current.runtimeSessionId,
          current.generation,
          current.projectId,
          current.repoId,
          current.worktreeId,
        ].join('\u0000')
      : undefined
  })
  // The machine's harnesses and the workspace agent, read when a launch, switch or comparison asks.
  const loadLaunchFacts = async (current: ChatConversation): Promise<LaunchFacts> => {
    const { readDirectLaunchModel } = await import('@adea-ai/workspace-ui/direct-session-model')
    const facts = await readLaunchFacts({
      client: props.client,
      runtime: props.runtime,
      scope: current.scope,
      workspaceId: props.workspaceId,
      readDefaultModel: () => readDirectLaunchModel(props.client, props.workspaceId),
    })
    setLaunchFacts(facts)
    // Customize starts from the last pick the person made on this device, if it still exists here.
    const memory = launchSelectionMemory()
    if (memory.remember && untrack(launchSelection).harnessId === undefined)
      setLaunchSelection(
        launchSelectionWithEffort(
          facts,
          rememberedLaunchSelection(facts, memory.last),
          memory.efforts
        )
      )
    return facts
  }
  // Switch agent, Fork from turn and Compare (adea#399, adea#402) offer this machine's agents.
  const agentChoices = async (): Promise<AgentChoices> => {
    const current = untrack(conversation)
    if (!current) throw new Error('This conversation is not open.')
    const facts = untrack(launchFacts) ?? (await loadLaunchFacts(current))
    return agentChoicesFromFacts(facts)
  }
  const launchDecision = createMemo(() => {
    const chatModel = model()
    const key = launchKey()
    const current = untrack(conversation)
    if (!chatModel || !key || !current) return undefined
    return createDevLaunchDecision({
      client: props.client,
      runtime: props.runtime,
      model: chatModel,
      conversation: current,
      workspaceId: props.workspaceId,
      costLatencyPreference: readCostLatencyPreference,
      effort: () => untrack(launchSelection).effort,
      loadFacts: () => loadLaunchFacts(current),
      onLaunched: (launched) => props.onLaunched?.(launched),
    })
  })
  const launchProps = () => {
    const decision = launchDecision()
    if (!decision) return {}
    const facts = launchFacts()
    return {
      decisionRequest: decision.decisionRequest,
      decisionConsumer: decision.decisionConsumer,
      // Customize choices come from the machine, so they appear once a launch has read it.
      ...(facts
        ? {
            customization: launchCustomization(facts, launchSelection(), {
              // A model belongs to one harness, so a new harness clears the model pin.
              harness: (harnessId) => {
                // The reasoning level belongs to the harness: the new one starts from its own.
                const effort = rememberedLaunchEffort(harnessId)
                setLaunchSelection({ harnessId, ...(effort ? { effort } : {}) })
                rememberLaunchSelection({ harnessId })
              },
              effort: (level) => {
                const { effort: _previous, ...rest } = untrack(launchSelection)
                setLaunchSelection(level ? { ...rest, effort: level } : rest)
                const family = effectiveLaunchFamily(facts, rest)
                if (family) rememberLaunchEffort(family, level)
              },
              model: (modelId) => {
                const next = { ...untrack(launchSelection), modelId }
                setLaunchSelection(next)
                // A model belongs to a harness even when the person never picked the harness.
                const harnessId = effectiveLaunchFamily(facts, next)
                rememberLaunchSelection(harnessId ? { harnessId, modelId } : {})
              },
            }),
          }
        : {}),
    }
  }

  return (
    <div class="workspace-runtime-chat" data-session-surface="chat" ref={(el) => (surface = el)}>
      <Show
        when={conversation()}
        fallback={
          <Empty class="h-full justify-center-safe overflow-y-auto" role="status">
            <Show when={attachmentError()} fallback={<Spinner label="Opening conversation" />}>
              <EmptyMedia variant="icon">
                <AlertCircle aria-hidden="true" />
              </EmptyMedia>
              <EmptyDescription>{attachmentError()}</EmptyDescription>
              <EmptyContent>
                <Button type="button" onClick={() => setRetry((value) => value + 1)}>
                  Retry conversation
                </Button>
                <Button type="button" variant="outline" onClick={() => props.onShowTerminal()}>
                  Show as terminal
                </Button>
              </EmptyContent>
            </Show>
          </Empty>
        }
      >
        {(active) => {
          const request = lifecycle.current()
          const scope = props.target.scope
          return (
            <>
              <Show when={chatSessionNeedsLaunch(active()) || launchHeld()}>
                <DevSessionLaunch
                  client={props.client}
                  runtime={props.runtime}
                  model={model()!}
                  conversation={active()}
                  workspaceId={props.workspaceId}
                  projectName={props.target.projectName}
                  branch={props.target.branch}
                  onShowTerminal={props.onShowTerminal}
                  typesIntoTerminal={props.target.showAgentTerminal !== undefined}
                  started={launchHeld()}
                  onLaunched={(launched) => {
                    if (!lifecycle.isCurrent(request)) return
                    if (launched.runtimeSessionId !== active().runtimeSessionId) return
                    setLaunchingId(undefined)
                    setConversation(launched)
                  }}
                />
              </Show>
              <Show when={!chatSessionNeedsLaunch(active())}>
                <div class={launchHeld() ? 'hidden' : 'contents'}>
                  <Show
                    when={!remoteSession()}
                    fallback={
                      <section aria-label="Remote child session" class="flex h-full flex-col">
                        <RemoteChildSummary
                          backLabel="Back to conversation"
                          onBack={() => {
                            remoteRequest++
                            setRemoteSession(undefined)
                          }}
                          session={remoteSession()}
                          busy={remoteOpening()}
                          actions={
                            <Show when={props.onOpenRemoteDev}>
                              <Button
                                variant="outline"
                                onClick={() => {
                                  const session = remoteSession()
                                  if (session)
                                    props.onOpenRemoteDev?.({
                                      scope: session.scope,
                                      intentId: session.remote.intentId,
                                      delegationId: session.remote.delegationId,
                                    })
                                }}
                              >
                                Open in Dev
                              </Button>
                            </Show>
                          }
                          onRecheck={() => {
                            const child = remoteSession()?.remote.delegationId
                            setRemoteSession(undefined)
                            if (child) void openChild(child)
                          }}
                        />
                      </section>
                    }
                  >
                    <ChatView
                      conversation={active()}
                      // A pane's own agent (launched alongside the session's run): only its run.
                      {...(props.target.terminalId !== undefined
                        ? { terminalId: props.target.terminalId }
                        : {})}
                      model={model()!}
                      dictation={props.dictation}
                      onJumpToTerminal={props.onShowTerminal}
                      // Continue in CLI: Dev view shows the terminal the agent now runs in.
                      {...(props.target.showAgentTerminal
                        ? {
                            onContinuedInTerminal: (handoff: TerminalHandoff) => {
                              if (!lifecycle.isCurrent(request)) return
                              props.target.showAgentTerminal?.(handoff.terminalId)
                            },
                          }
                        : {})}
                      // A structured run whose harness ended starts again here; chat follows the
                      // session the host now has.
                      onRestarted={(launched) => {
                        if (!lifecycle.isCurrent(request)) return
                        if (launched.runtimeSessionId !== active().runtimeSessionId) return
                        setConversation(launched)
                      }}
                      // #1177 production handoff supply: the view derives from the
                      // live conversation plus canonical workspace-lead facts
                      // resolved above; session-stop and reconnect stay
                      // model-backed, lead cancellation runs the canonical
                      // lead-turn cancel path, and handoff requests run the
                      // canonical admission path.
                      // Only while the workspace lead coordinates this session: a direct session
                      // has no handoff to show, so the chat is just its transcript and composer.
                      handoff={
                        leadSupply().turn
                          ? {
                              leadTurn: leadSupply().turn,
                              leadAgent: leadSupply().agent,
                              leadChannelId: leadSupply().channelId,
                              childObservations: childObservations(),
                            }
                          : undefined
                      }
                      {...launchProps()}
                      harnessOffer={harnessOffer}
                      agentChoices={agentChoices}
                      runtime={props.runtime}
                      onOpenConversation={(opened) => props.onLaunched?.(opened)}
                      onOpenChild={leadSupply().turn ? openChild : undefined}
                      childOpening={remoteOpening()}
                      openableChildIds={openableChildIds()}
                      onCancelChild={leadSupply().turn ? cancelChild : undefined}
                      childCancelPending={childCancelPending()}
                      childCancelNotice={childCancelNotice()}
                      onLeadStop={leadSupply().turn ? cancelWorkspaceLead : undefined}
                      onRequestHandoff={requestWorkspaceHandoff}
                      onRefreshLead={() => resolveLeadSupply(true)}
                      isHandoffConflict={isHandoffConflictError}
                      readingPosition={props.modelHost.readingPosition(scope, active())}
                      onReadingPositionChange={(identity, position) => {
                        if (!lifecycle.isCurrent(request)) return
                        props.modelHost.setReadingPosition(scope, identity, position)
                      }}
                      draftRevision={props.modelHost.draftRevision(
                        scope,
                        active().runtimeSessionId
                      )}
                      onDraftChange={createDesktopChatDraftChangeHandler({
                        scope,
                        modelHost: props.modelHost,
                        lifecycle,
                        request,
                        onConversationChange: setConversation,
                      })}
                    />
                  </Show>
                </div>
              </Show>
            </>
          )
        }}
      </Show>
    </div>
  )
}

type FirstRunState = Readonly<{
  request: number
  facts: FirstRunFacts
  model: ChatConversationModel
  port: ReturnType<typeof createFirstRunRuntimePort>
  scope: Scope
  sessionProjectId?: string
}>

/**
 * Dev view's first run on the desktop: a harness to run on and a project, then
 * the first conversation. It shows only
 * while the runtime has no session; the attached conversation opens as chat.
 */
export function DevFirstRun(
  props: DevSessionChatHost &
    Readonly<{
      fallback: JSX.Element
      onAddProject(): void
      /** Opens New session for a project that has a repository but no session yet. */
      onNewSession?(projectId: string): void
      /** A project added or removed changes what first run can offer, so it reloads the facts. */
      projectCount?: number
      onAttached(conversation: ChatConversation): void
    }>
): JSX.Element {
  const [state, setState] = createSignal<FirstRunState>()
  const [refreshing, setRefreshing] = createSignal(false)
  const lifecycle = createDesktopChatLifecycleFence()

  // What a load starts from. These reads make auth/workspace changes start a fresh scoped load.
  const loadInput = () => ({
    client: props.client,
    modelHost: props.modelHost,
    runtime: props.runtime,
    temporary: props.temporary,
    workspaceId: props.workspaceId,
    projectCount: props.projectCount,
    scope: props.runtime.preferenceScope?.(),
    ready: props.runtime.state().status === 'ready',
  })
  let priorInput: ReturnType<typeof loadInput> | undefined
  createEffect(loadInput, (input) => {
    const previous = priorInput
    priorInput = input
    const visible = state()
    // A project-only refresh may keep the read-only picker mounted. No persisted
    // launch state is usable until the authoritative refresh has completed.
    const keepPicker =
      visible?.facts.harness.state === 'none' &&
      previous !== undefined &&
      input.projectCount !== previous.projectCount &&
      input.client === previous.client &&
      input.runtime === previous.runtime &&
      input.modelHost === previous.modelHost &&
      input.temporary === previous.temporary &&
      input.workspaceId === previous.workspaceId &&
      input.ready &&
      input.scope !== undefined &&
      sameScope(input.scope, visible.scope)
    if (!keepPicker) setState(undefined)
    setRefreshing(keepPicker)
    const request = lifecycle.begin()
    void load(request, input).then((next) => {
      if (!lifecycle.isCurrent(request)) return
      setState(next)
      setRefreshing(false)
    })
    return () => lifecycle.invalidate()
  })

  async function load(
    request: number,
    input: ReturnType<typeof loadInput> = loadInput()
  ): Promise<FirstRunState | undefined> {
    const { runtime, client, workspaceId, modelHost } = input
    await runtime.ready?.catch(() => undefined)
    if (!lifecycle.isCurrent(request)) return undefined
    const scope = runtime.preferenceScope?.()
    if (!scope || scope.workspaceId !== workspaceId || runtime.state().status !== 'ready')
      return undefined
    try {
      const model = modelHost.get(scope)
      const projection = await runtime.projection?.(scope)
      if (!projection || !lifecycle.isCurrent(request)) return undefined
      const port = createFirstRunRuntimePort(runtime, scope, model)
      const [worktreePage, workspace, harness] = await Promise.all([
        readWorktrees(runtime, scope),
        // The hosted workspace is optional: a machine with no account or no network launches as
        // its own lead profile instead of showing no conversation at all.
        client.getWorkspace(workspaceId).catch(() => undefined),
        port.readHarness().catch(() => ({ state: 'none' as const })),
      ])
      const resolve = (agents: Parameters<typeof resolveDesktopFirstRun>[0]['agents']) =>
        resolveDesktopFirstRun({
          harness,
          projection,
          worktrees: worktreePage.items,
          agents,
        })
      let resolution = resolve(workspace?.agents ?? [])
      let onOwn = false
      if (!resolution.context) {
        // No usable hosted agent (no account, no network, or a guest with none): this machine's
        // own lead profile stands in, and the conversation runs on an installed harness.
        resolution = resolve([deviceLeadAgent()])
        onOwn = resolution.context !== undefined
      }
      let context = resolution.context
      if (onOwn && context) {
        // The harness and model picked last on this device, else the first launchable harness.
        // A remembered model goes with the launch as the harness spells it (`<provider>/<model>`),
        // so the host can credit usage and Context goes live for a guest too (#246).
        const choice = deviceLaunchChoice(
          await readInstallations(runtime, scope).catch(() => []),
          launchSelectionMemory().last
        )
        // A named installed harness always runs; the workspace default may name none here.
        if (choice)
          context = {
            ...context,
            harnessInstallationId: choice.installation.id,
            attachTerminal: !choice.installation.acp,
            ...(choice.modelId ? { modelId: choice.modelId } : {}),
            ...(ignoresLaunchModel(choice.installation) ? { harnessDefaultModel: true } : {}),
          }
      }
      const portForLaunch = createFirstRunRuntimePort(runtime, scope, model, context)
      const guard =
        <T,>(run: () => Promise<T>) =>
        async () => {
          if (!lifecycle.isCurrent(request)) throw new Error('First-run authority changed')
          const result = await run()
          if (!lifecycle.isCurrent(request)) throw new Error('First-run authority changed')
          return result
        }
      return {
        request,
        facts: resolution.facts,
        model,
        port: {
          ...portForLaunch,
          installHarness: (id) => guard(() => portForLaunch.installHarness(id))(),
          harnessInstallStatus: (id) => guard(() => portForLaunch.harnessInstallStatus(id))(),
          createConversation: (launch) => guard(() => portForLaunch.createConversation(launch))(),
        },
        scope,
        ...(resolution.sessionProjectId ? { sessionProjectId: resolution.sessionProjectId } : {}),
      }
    } catch {
      // A missing or refused authority must not become a synthetic onboarding
      // state; Dev view's own empty state stays the truthful fallback.
      return undefined
    }
  }

  return (
    <Show when={state()} fallback={props.fallback}>
      {(onboarding) => (
        <div class="workspace-runtime-chat">
          <FirstRunOnboarding
            facts={onboarding().facts}
            refreshing={refreshing()}
            port={onboarding().port}
            onAction={async (kind) => {
              if (kind === 'sign_in') return props.onSignIn()
              if (kind === 'add_project') props.onAddProject()
              if (kind === 'new_session') {
                const projectId = onboarding().sessionProjectId
                if (projectId) props.onNewSession?.(projectId)
              }
            }}
            onHarnessInstalled={() => {
              // The new harness is discovered: re-read the facts so the launch names it.
              const nextRequest = lifecycle.begin()
              void load(nextRequest).then((next) => {
                if (lifecycle.isCurrent(nextRequest) && next) setState(next)
              })
            }}
            onConversation={createFirstRunConversationHandler({
              currentModel: () => state()?.model,
              getModel: () => onboarding().model,
              lifecycle,
              onAttached: props.onAttached,
              request: onboarding().request,
            })}
          />
        </div>
      )}
    </Show>
  )
}

async function readWorktrees(runtime: DevRuntimeService, scope: Scope): Promise<WorktreePage> {
  const reply = await runtime.execute(
    buildDevCommand({
      operation: 'dev.worktree.list',
      scope,
      body: { archived: false, limit: 50 },
    })
  )
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.value as WorktreePage
}
