import {
  deriveChatNotifications,
  publishChatNotifications,
  type ChatNotification,
  type ChatNotificationInput,
  type DesktopNotificationSink,
} from '@adea-ai/dev-view/chat/notifications'

import type { NoticeTarget } from './desktop-notices'

type HarnessRun = ChatNotificationInput['currentRuns'][number]

export type NativeNotificationRequest = Readonly<{
  title: string
  body: string
  /** Set only when the person turned the sound off; the OS default plays otherwise. */
  silent?: boolean
}>

/** Fixed, value-free text per kind; nothing from the session or the run reaches the OS. */
export const RUN_NOTIFICATION_BODIES: Readonly<Record<ChatNotification['kind'], string>> = {
  awaiting_input: 'A conversation needs your input.',
  awaiting_approval: 'A conversation needs your approval.',
  completed: 'A conversation finished.',
  failed: 'A conversation hit an error.',
}

export type NativeNotificationApi = Readonly<{
  /** `target` is where a click opens (desktop-notices.ts); Electrobun's own call ignores it. */
  showNotification?: (request: NativeNotificationRequest, target?: NoticeTarget) => void
}>

/** A successful call means only that the host API call returned. */
export type NativeNotificationRequestStatus =
  | Readonly<{ status: 'requested' }>
  | Readonly<{ status: 'unavailable'; reason: 'api_missing' | 'request_failed' }>

export type RunNotificationPublisher = Readonly<{
  /** Establish the starting point after the host and its durable stores exist. */
  seed(): void
  /** Called by the host bus; only a run's durable status and what it newly waits for are observed. */
  onPublishedEvent(event: string, payload?: unknown): void
  /** Fences callbacks retained by an old host composition. */
  dispose(): void
}>

/**
 * Make a fixed, value-free OS request. The pure intent may contain a session
 * ID and a redacted title for in-app use, but none of those fields cross this
 * native boundary. Electrobun's void return confirms only that the call
 * returned; it is not a delivery receipt.
 */
export function requestNativeChatNotification(
  api: NativeNotificationApi | undefined,
  intent: ChatNotification,
  options: Readonly<{ sound?: boolean; target?: NoticeTarget }> = {}
): NativeNotificationRequestStatus {
  if (!api || typeof api.showNotification !== 'function')
    return { status: 'unavailable', reason: 'api_missing' }
  try {
    api.showNotification(
      {
        title: 'ADEA',
        body: RUN_NOTIFICATION_BODIES[intent.kind] ?? 'A conversation needs your attention.',
        ...(options.sound === false ? { silent: true } : {}),
      },
      options.target
    )
    return { status: 'requested' }
  } catch {
    return { status: 'unavailable', reason: 'request_failed' }
  }
}

const WAITS: ReadonlySet<string> = new Set(['awaiting_input', 'awaiting_approval'])

/** Something is asked; a finished turn is at the prompt too, but asks nothing. */
const isWaiting = (run: HarnessRun | undefined): boolean =>
  run !== undefined && WAITS.has(run.state) && !run.turn

/**
 * Compares the durable HarnessRun snapshots on the shell publish path.
 * `RunHistoryStore` retains up to 200 terminal records per scope, but active
 * records are never evicted, so the snapshot is not a hard 200-record cap.
 */
export function createHarnessRunNotificationPublisher(input: {
  readRuns: () => readonly HarnessRun[]
  focusedSessionId: () => string | undefined
  windowFocused: () => boolean
  /** Gets every kind: the switches are read per destination (activity-delivery.ts). */
  request: DesktopNotificationSink
  /** A wait of a session that is not on screen while ADEA is in front (held-waits.ts). */
  hold?: DesktopNotificationSink
  /** A session with nothing that waits: what was held for it is over. */
  release?: (runtimeSessionId: string) => void
}): RunNotificationPublisher {
  let previousRuns: readonly HarnessRun[] | undefined
  let disposed = false

  function snapshot(): readonly HarnessRun[] {
    return [...input.readRuns()]
  }

  /** A held wait that ended is over: a later one of its session is told on its own. */
  function releaseEnded(runs: readonly HarnessRun[]): void {
    if (!input.release) return
    const waiting = new Set(runs.filter(isWaiting).map((run) => run.runtimeSessionId))
    for (const { runtimeSessionId } of runs)
      if (!waiting.has(runtimeSessionId)) input.release(runtimeSessionId)
  }

  function seed(): void {
    if (disposed) return
    try {
      previousRuns = snapshot()
    } catch {
      // A failed initial read must not turn persisted old runs into fresh alerts.
      previousRuns = undefined
    }
  }

  function onPublishedEvent(event: string, payload?: unknown): void {
    if (
      disposed ||
      event !== 'dev.harness.updated' ||
      !payload ||
      typeof payload !== 'object' ||
      !('kind' in payload) ||
      (payload.kind !== 'run.status' && payload.kind !== 'run.waiting')
    )
      return

    let currentRuns: readonly HarnessRun[]
    try {
      currentRuns = snapshot()
    } catch {
      // Keep the last good baseline; the next durable event can retry the read.
      return
    }

    if (payload.kind === 'run.waiting') {
      const { harnessRunId, asked } = payload as { harnessRunId?: unknown; asked?: unknown }
      const state = asked === 'question' ? 'awaiting_input' : 'awaiting_approval'
      const run = currentRuns.find(({ id }) => id === harnessRunId)
      if (run) notify([{ ...run, state }], [{ ...run, state: 'working' }], [run])
      return
    }

    const before = previousRuns
    // Advance first, even when the model suppresses this transition or the
    // native request fails, so a later event cannot replay it as a new alert.
    previousRuns = currentRuns
    releaseEnded(currentRuns)
    if (!before) return
    const earlier = new Map(before.map((run) => [run.id, run]))
    // A run that waits for the other of two things already said so when it was asked.
    notify(
      currentRuns.filter((run) => !(isWaiting(run) && isWaiting(earlier.get(run.id)))),
      before
    )
  }

  function notify(
    currentRuns: readonly HarnessRun[],
    before: readonly HarnessRun[],
    presented = currentRuns
  ): void {
    try {
      const shown = input.focusedSessionId()
      const transitions: ChatNotificationInput = {
        currentRuns,
        previousRuns: before,
        // Display names and other session metadata are unnecessary at the
        // host boundary; the native sink always discards intent text anyway.
        sessions: [],
        focusedSessionId: shown,
        windowFocused: input.windowFocused(),
      }
      if (input.hold && transitions.windowFocused && shown !== undefined)
        for (const intent of deriveChatNotifications({ ...transitions, windowFocused: false })) {
          if (!WAITS.has(intent.kind) || intent.runtimeSessionId === shown) continue
          // A question beside an open approval: the approval is what stays held.
          if (
            presented.some((run) => intent.id.startsWith(`${run.id}:`) && run.state === intent.kind)
          )
            input.hold(intent)
        }
      publishChatNotifications(transitions, (intent) => {
        try {
          input.request(intent)
        } catch {
          // Notification failures are intentionally silent and isolated from
          // the already-durable runtime transition.
        }
      })
    } catch {
      // Presentation must never affect the host's command/event path.
    }
  }

  return {
    seed,
    onPublishedEvent,
    dispose() {
      disposed = true
      previousRuns = undefined
    },
  }
}
