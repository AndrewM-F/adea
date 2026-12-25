/*
 * History pane section (#716, #400): reads the canonical event log of the one
 * bound runtime session through the same `runtime-events-v1` path Chat uses,
 * plus its durable HarnessRun history, and renders the pure HistoryPane. The
 * "All sessions" scope adds a bounded read of the workspace's other sessions
 * (`all-sessions-scan`), a jump to a result's session and event, and a
 * confirmed resume of a session's run. The section keeps no store of its own:
 * closing the pane closes every stream and drops the scan.
 */
import type {
  DevOperation,
  HarnessRun,
  RuntimeConnectionInventorySnapshot,
  RuntimeEvent,
  RuntimeSession,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import '@adea-ai/app-ui/dev-view.css'
import { createNoticeToast, notifyInfo, notifySuccess } from '@adea-ai/app-ui/lib/notify'
import { Show, createEffect, createSignal, onCleanup, untrack } from 'solid-js'

import { HARNESS_RUNS_POLL_MS } from '../agents/harness-status-model'
import { reopenRun } from '../agents/reopen-run'
import { openRuntimeEventStream } from '../chat/model/event-stream-core'
import { readRuntimeEventHistory } from '../chat/model/history'
import type { ConversationSearchJump } from '../chat/search'
import { ResumeRefusedError, type ResumeTarget } from './all-sessions-model'
import type { AllSessionsFeed } from './all-sessions-results'
import {
  newestScanOnly,
  readEventWindow,
  replayProven,
  scanAllSessions,
  withEarlierPrompts,
  type AllSessionsScan,
} from './all-sessions-scan'
import {
  eventRevealRequest,
  hasEventRevealConsumer,
  requestEventReveal,
  settleEventReveal,
} from './event-reveal'
import { HistoryPane, type HistoryPaneStatus, type HistoryScope } from './history-pane'
import { observePerFrame, sameSnapshot } from './stream-frames'
import { isResumable } from './run-history-model'
import { newestRun, newestRunActive, transcriptIsStale } from './turns-model'
import {
  DevUtilityContextChangedError,
  createDevUtilityFenceSource,
  hasDevUtilitySession,
  isDevUtilityContextChanged,
  type DevUtilityContext,
  type DevUtilityContextReader,
  type DevUtilityFence,
} from '../utility-context'
import { createPoll } from '../polling'
import { executeDevUtilityCommand, readDevUtilityCommand } from '../utility-command'

/** Where a "Go to" or a finished resume sends the host: open this session. */
export type HistorySessionTarget = Readonly<{
  projectId: string
  runtimeSessionId: string
  /** The terminal to show there; with `agent`, the one the session's agent now runs in. */
  terminalId?: string
  agent?: true
}>

export type SessionHistorySectionProps = {
  context: DevUtilityContextReader
  /** Select a session in the host (Dev or Chat); absent hosts only reveal in place. */
  onOpenSession?: (target: HistorySessionTarget) => void
}

const SCOPE_KEY = 'adea.dev.history.scope.v1'
/** A scan older than this is read again when the scope is chosen. */
const SCAN_FRESH_MS = 30_000
/** How long History waits for Chat's transcript to show an event before saying so. */
const REVEAL_WAIT_MS = 6_000
/** One toast for a Go to or a resume; the newest outcome replaces the last. */
const OUTCOME = { key: 'history-outcome' }

// The timer only settles a stale reveal request.
const later = (run: () => void, ms: number) => void setTimeout(run, ms)

function readScope(): HistoryScope {
  try {
    return window.localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'session'
  } catch {
    return 'session'
  }
}

function writeScope(scope: HistoryScope): void {
  try {
    window.localStorage.setItem(SCOPE_KEY, scope)
  } catch {
    // Storage may be blocked: the choice holds for this page load.
  }
}

/** Runtime identity of the whole workspace, independent of the open session. */
function scanKey(context: DevUtilityContext): string | undefined {
  const scope = context.scope
  return scope && context.runtime.state().status === 'ready'
    ? JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId])
    : undefined
}

type HistoryFeed = Readonly<{
  key: string
  status: HistoryPaneStatus
  events: readonly RuntimeEvent[]
  bounded: boolean
  /** The host proved its replay finished; until then the list may be incomplete. */
  confirmed: boolean
  session?: RuntimeSession
  runs: readonly HarnessRun[]
  installationCapabilities?: ReadonlyMap<string, readonly string[]>
}>

/** Each installed harness's capabilities by installation id; undefined when they cannot be read. */
async function readCapabilities(
  fence: DevUtilityFence
): Promise<ReadonlyMap<string, readonly string[]> | undefined> {
  const inventory = await readDevUtilityCommand<RuntimeConnectionInventorySnapshot>(
    fence,
    'dev.harness.inventory',
    {}
  ).catch(() => undefined)
  return inventory && sameScope(inventory.scope, fence.context.scope)
    ? new Map(inventory.items.map((item) => [item.id, item.capabilities] as const))
    : undefined
}

function sessionKey(context: ReturnType<DevUtilityContextReader>): string | undefined {
  if (context.runtime.state().status !== 'ready' || !hasDevUtilitySession(context)) return undefined
  const scope = context.scope!
  return JSON.stringify([
    context.revision,
    scope.accountId,
    scope.workspaceId,
    scope.runtimeNodeId,
    context.runtimeSessionId,
    context.sessionGeneration,
  ])
}

export function SessionHistorySection(props: SessionHistorySectionProps) {
  const context = () => props.context()
  const fences = createDevUtilityFenceSource(context)
  onCleanup(() => fences.dispose())
  const [feed, setFeed] = createSignal<HistoryFeed | undefined>(undefined, { equals: sameSnapshot })
  const [attempt, setAttempt] = createSignal(0)
  const key = () => sessionKey(context())

  // --- All sessions: a bounded scan of the workspace, kept while the pane is open.
  const [historyScope, setHistoryScope] = createSignal<HistoryScope>(readScope())
  const [all, setAll] = createSignal<AllSessionsFeed>({ status: 'loading' })
  const [scanAttempt, setScanAttempt] = createSignal(0)
  // The event a Dev "Go to" asked for; kept until its session's feed shows it.
  const [focus, setFocus] = createSignal<{ sessionId: string; eventId: string }>()
  const workspaceKey = () => scanKey(context())
  let disposed = false
  const beginScan = newestScanOnly()
  let scannedFor: { key: string; attempt: number; scan: AllSessionsScan } | undefined
  onCleanup(() => {
    disposed = true
  })

  // A fence over the workspace only: the scan outlives a change of open session.
  const workspaceFence = (): DevUtilityFence | undefined => {
    const captured = context()
    const identity = scanKey(captured)
    if (!identity || !captured.scope) return undefined
    return {
      context: captured,
      key: identity,
      isCurrent: () =>
        !disposed && context().runtime === captured.runtime && scanKey(context()) === identity,
    }
  }

  const scan = async (fence: DevUtilityFence, soft: boolean) => {
    const { runtime, scope: workspace } = fence.context
    const newest = beginScan()
    if (!soft) setAll({ status: 'loading' })
    const list =
      <T extends { scope: Scope }>(command: DevOperation, base: object) =>
      async (cursor: string | undefined) => {
        const page = await executeDevUtilityCommand<{
          items: readonly T[]
          nextCursor?: string
        }>(fence, command, { ...base, ...(cursor ? { cursor } : {}) })
        return {
          ...page,
          items: page.items.filter((item) => sameScope(item.scope, workspace)),
        }
      }
    try {
      const result = await scanAllSessions({
        assertCurrent: () => {
          if (!fence.isCurrent()) throw new DevUtilityContextChangedError()
        },
        listSessions: list<RuntimeSession>('dev.session.list', { archived: false, limit: 200 }),
        listRuns: list<HarnessRun>('dev.harness.runs', { limit: 500 }),
        readWindow: async (session) => {
          const bound = {
            service: runtime,
            scope: workspace!,
            runtimeSessionId: session.id,
            generation: session.generation,
          }
          const window = await readEventWindow(
            await openRuntimeEventStream({
              ...bound,
              resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
            })
          )
          return withEarlierPrompts(window, session.generation, async (earlierGeneration) => {
            const page = await readRuntimeEventHistory({ ...bound, earlierGeneration, limit: 500 })
            return {
              events: page.items,
              bounded: page.nextCursor !== undefined || page.historyStart === 'retention_boundary',
            }
          })
        },
      })
      if (!newest()) return
      // Which harnesses can resume, so Resume is offered only where it can work. A failed read
      // leaves it to the runtime, which refuses a harness without `resume` itself.
      const installationCapabilities = await readCapabilities(fence)
      if (!newest()) return
      const scanned = installationCapabilities ? { ...result, installationCapabilities } : result
      scannedFor = { key: fence.key, attempt: scanAttempt(), scan: scanned }
      setAll({ status: 'ready', scan: scanned })
    } catch (error) {
      if (disposed || !newest() || isDevUtilityContextChanged(error)) return
      if (!soft) setAll({ status: 'unavailable' })
    }
  }

  createEffect(
    () => [historyScope(), workspaceKey(), scanAttempt()] as const,
    ([chosen, identity, tries]) => {
      if (chosen !== 'all' || !identity) return
      const fresh = scannedFor
      if (
        fresh?.key === identity &&
        fresh.attempt === tries &&
        Date.now() - fresh.scan.scannedAt < SCAN_FRESH_MS
      ) {
        beginScan()
        setAll({ status: 'ready', scan: fresh.scan })
        return
      }
      // The scan runs on a scope, identity or retry change only (main's `on`): the fence and
      // everything the scan reads are taken as they are now, not as dependencies.
      const fence = untrack(workspaceFence)
      if (fence) void untrack(() => scan(fence, false))
    }
  )

  const chooseScope = (next: HistoryScope) => {
    writeScope(next)
    setHistoryScope(next)
  }

  const sessionRecord = (runtimeSessionId: string) =>
    all().scan?.sessions.find((candidate) => candidate.id === runtimeSessionId) ??
    (feed()?.session?.id === runtimeSessionId ? feed()?.session : undefined)

  const go = (jump: ConversationSearchJump) => {
    const bound = context().runtimeSessionId
    if (jump.runtimeSessionId !== bound) {
      const record = sessionRecord(jump.runtimeSessionId)
      if (!record) return void notifyInfo('That session is no longer open.', OUTCOME)
      props.onOpenSession?.({ projectId: record.projectId, runtimeSessionId: record.id })
    }
    const eventId = jump.eventId
    if (!eventId) return
    if (!hasEventRevealConsumer()) {
      // Kept until the pane finds the event or the host proves the replay
      // finished without it: no timer decides that the event is missing.
      return setFocus({ sessionId: jump.runtimeSessionId, eventId })
    }
    const token = requestEventReveal(jump.runtimeSessionId, eventId)
    later(() => {
      if (eventRevealRequest()?.token !== token) return
      settleEventReveal(token)
      if (!disposed) notifyInfo('That event is no longer shown in the conversation.', OUTCOME)
    }, REVEAL_WAIT_MS)
  }

  const resume = async (target: ResumeTarget) => {
    const fence = workspaceFence()
    const record = sessionRecord(target.runtimeSessionId)
    if (!fence || !record) throw new ResumeRefusedError('the session is no longer available.')
    const page = await executeDevUtilityCommand<{ items: readonly HarnessRun[] }>(
      fence,
      'dev.harness.runs',
      { runtimeSessionId: target.runtimeSessionId, limit: 500 }
    )
    const runs = page.items.filter((run) => run.runtimeSessionId === target.runtimeSessionId)
    const run = runs.find((candidate) => candidate.id === target.harnessRunId)
    // The list is only as fresh as the scan: resume the run it showed only if
    // that run is still the session's newest and still resumable.
    if (!run || newestRun(runs)?.id !== run.id || !isResumable(run))
      throw new ResumeRefusedError('the run has changed since this list was read.')
    await startAgain(fence, run, record.projectId)
    notifySuccess(`Resumed “${target.title}”`, OUTCOME)
  }

  /** Starts an ended run's agent again in a terminal and shows it, as the Agents pane does. */
  const startAgain = async (fence: DevUtilityFence, run: HarnessRun, projectId: string) => {
    const reopened = await reopenRun(fence.context.runtime, fence.context.scope!, run)
    if (!reopened.ok) throw new ResumeRefusedError(reopened.message)
    // What the lists showed is now out of date; read them again in place.
    setScanAttempt((count) => count + 1)
    setAttempt((count) => count + 1)
    if (!fence.isCurrent()) return
    props.onOpenSession?.({
      projectId,
      runtimeSessionId: run.runtimeSessionId,
      terminalId: reopened.value.terminalId,
      agent: true,
    })
  }

  // An agent that ends by itself changes its run and nothing else this pane reads.
  let rereadRuns: (() => Promise<void>) | undefined
  createPoll(() => rereadRuns?.(), HARNESS_RUNS_POLL_MS, { immediate: false })

  const [resumingRun, setResumingRun] = createSignal(false)
  const [resumeError, setResumeError] = createSignal<string>()
  createNoticeToast(() => resumeError() && `The run could not be resumed: ${resumeError()}`, {
    key: 'history-run-resume-error',
  })
  const resumeRun = async (harnessRunId: string) => {
    const fence = workspaceFence()
    const shown = untrack(current)
    const run = shown?.runs.find((candidate) => candidate.id === harnessRunId)
    if (!fence || !shown?.session || !run || untrack(resumingRun)) return
    setResumingRun(true)
    setResumeError(undefined)
    try {
      await startAgain(fence, run, shown.session.projectId)
    } catch (error) {
      if (!disposed && !isDevUtilityContextChanged(error))
        setResumeError(
          error instanceof ResumeRefusedError
            ? error.message
            : 'the runtime did not accept the request.'
        )
    } finally {
      if (!disposed) setResumingRun(false)
    }
  }

  createEffect(
    () => [key(), attempt()] as const,
    ([current]) => {
      setFeed(undefined)
      if (!current) return
      const fence = fences.capture('session')
      if (!fence || sessionKey(fence.context) !== current) return
      const { runtimeSessionId, sessionGeneration, scope } = fence.context
      let closed = false
      let stream: Awaited<ReturnType<typeof openRuntimeEventStream>> | undefined
      let unsubscribe: (() => void) | undefined
      let session: RuntimeSession | undefined
      let runs: readonly HarnessRun[] = []
      let installationCapabilities: HistoryFeed['installationCapabilities']
      let shown: HistoryPaneStatus | undefined
      const publish = (status: HistoryPaneStatus) => {
        if (closed || !fence.isCurrent()) return
        shown = status
        const state = stream?.state()
        setFeed({
          key: current,
          status,
          events: state?.events ?? [],
          bounded: state ? !state.retention.complete : false,
          confirmed: stream ? replayProven(stream) : false,
          ...(session ? { session } : {}),
          runs,
          ...(installationCapabilities ? { installationCapabilities } : {}),
        })
      }
      const readRuns = async () => {
        const page = await executeDevUtilityCommand<{ items: readonly HarnessRun[] }>(
          fence,
          'dev.harness.runs',
          { runtimeSessionId: runtimeSessionId! }
        )
        return page.items.filter(
          (run) => run.runtimeSessionId === runtimeSessionId && sameScope(run.scope, scope)
        )
      }
      // A failed re-read keeps the runs shown; the poll asks again.
      rereadRuns = async () => {
        if (!shown || !fence.isCurrent()) return
        runs = await readRuns()
        publish(shown)
      }
      // Beside the history, never ahead of it: the inventory can take a while to read.
      void readCapabilities(fence).then((capabilities) => {
        installationCapabilities = capabilities
        if (capabilities && shown) publish(shown)
      })
      void (async () => {
        try {
          const [record, listed] = await Promise.all([
            executeDevUtilityCommand<RuntimeSession>(
              fence,
              'dev.session.get',
              { runtimeSessionId: runtimeSessionId! },
              { kind: 'runtime_session', id: runtimeSessionId!, generation: sessionGeneration! }
            ),
            readRuns().catch((error: unknown) => {
              if (isDevUtilityContextChanged(error)) throw error
              return []
            }),
          ])
          if (closed) return
          session = record
          runs = listed
          // A terminal-only session publishes no structured feed; saying so is
          // truer than an empty list that looks like "nothing was ever asked".
          if (record.projection === 'terminal_fallback') {
            publish('no_feed')
            return
          }
          publish('loading')
          stream = await openRuntimeEventStream({
            service: fence.context.runtime,
            scope: scope!,
            runtimeSessionId: runtimeSessionId!,
            resource: { kind: 'runtime_session', id: record.id, generation: record.generation },
            generation: record.generation,
          })
          if (closed) {
            stream.close()
            return
          }
          const observe = () => {
            const state = stream?.state()
            if (!state || !transcriptIsStale(state.availability)) return publish('ready')
            // Stop reading a window that has a gap or belongs to an older
            // generation and say so; Try again reopens against the current
            // session record.
            unsubscribe?.()
            stream?.close()
            stream = undefined
            publish('stale')
          }
          unsubscribe = observePerFrame(stream, observe)
          observe()
        } catch (error) {
          if (closed || isDevUtilityContextChanged(error)) return
          publish('unavailable')
        }
      })()
      return () => {
        closed = true
        rereadRuns = undefined
        unsubscribe?.()
        stream?.close()
      }
    }
  )

  const current = () => {
    const value = feed()
    return value && value.key === key() ? value : undefined
  }

  return (
    <Show
      when={hasDevUtilitySession(context())}
      fallback={
        <p class="dev-pane-state__line" role="status">
          No session attached.
        </p>
      }
    >
      <HistoryPane
        status={
          context().runtime.state().status !== 'ready'
            ? 'not_ready'
            : (current()?.status ?? 'loading')
        }
        events={current()?.events ?? []}
        session={current()?.session}
        runs={current()?.runs ?? []}
        bounded={current()?.bounded ?? false}
        confirmed={current()?.confirmed ?? false}
        runActive={newestRunActive(current()?.runs ?? [])}
        onRetry={() => setAttempt((count) => count + 1)}
        onGo={go}
        scope={historyScope()}
        onScopeChange={chooseScope}
        all={workspaceKey() ? all() : undefined}
        boundSessionId={context().runtimeSessionId}
        onRetryAll={() => void setScanAttempt((count) => count + 1)}
        onResume={resume}
        // One agent at a time works in the session; a sleeping one wakes when it is opened.
        onResumeRun={
          current()?.session &&
          !current()?.session?.sleep &&
          !newestRunActive(current()?.runs ?? [])
            ? (harnessRunId) => void resumeRun(harnessRunId)
            : undefined
        }
        resumingRun={resumingRun()}
        installationCapabilities={current()?.installationCapabilities}
        focusEventId={
          focus()?.sessionId === context().runtimeSessionId ? focus()?.eventId : undefined
        }
        onFocusResult={(found) => {
          setFocus(undefined)
          if (!found) notifyInfo('That prompt is no longer in the retained history.', OUTCOME)
        }}
      />
    </Show>
  )
}
