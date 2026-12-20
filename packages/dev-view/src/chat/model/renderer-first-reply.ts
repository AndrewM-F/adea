import type { RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'
import {
  createFirstReplyRecorder,
  type FirstReplyDimensions,
  type FirstReplyRecorder,
  type FirstReplyTrace,
} from '@adea-ai/types/first-reply-latency'

/** Measurements stay in the renderer's local Performance timeline, bounded and without content. */
export const FIRST_REPLY_RENDERER_MARK = 'adea.first-reply.renderer'
const MAX_TRACES = 512
const DEADLINE_MS = 120_000
let nextKey = 0

function retainTrace(trace: FirstReplyTrace): void {
  if (typeof performance.mark !== 'function') return
  if (performance.getEntriesByName(FIRST_REPLY_RENDERER_MARK, 'mark').length >= MAX_TRACES)
    performance.clearMarks(FIRST_REPLY_RENDERER_MARK)
  performance.mark(FIRST_REPLY_RENDERER_MARK, { detail: trace })
}

const rendererRecorder = createFirstReplyRecorder({ capacity: MAX_TRACES, onEnded: retainTrace })

export type ReplyPaintTarget = Readonly<{ userEventId: string; textEventId: string }>

type InitialReply = { key: string; deadline: number; timer: ReturnType<typeof setTimeout> }
const initialReplies = new Map<string, InitialReply>()

function initialIdentity(
  scope: Scope,
  kind: 'request' | 'session',
  id: string,
  generation?: number
) {
  return JSON.stringify([
    scope.accountId,
    scope.workspaceId,
    scope.runtimeNodeId,
    kind,
    id,
    generation,
  ])
}

function endInitial(identity: string, code?: string): void {
  const reply = initialReplies.get(identity)
  if (!reply) return
  initialReplies.delete(identity)
  clearTimeout(reply.timer)
  if (code) rendererRecorder.fail(reply.key, code)
  else rendererRecorder.timeout(reply.key)
}

function storeInitial(identity: string, key: string, deadline: number): void {
  if (initialReplies.has(identity)) endInitial(identity, 'superseded')
  if (initialReplies.size >= MAX_TRACES) {
    const oldest = initialReplies.keys().next().value
    if (oldest !== undefined) endInitial(oldest, 'superseded')
  }
  const timer = setTimeout(() => endInitial(identity), Math.max(0, deadline - performance.now()))
  if (typeof timer === 'object' && timer !== null) (timer as { unref?: () => void }).unref?.()
  initialReplies.set(identity, { key, deadline, timer })
}

/** Begin before launch decision resolution, or at model creation for a directly prompted session. */
export function beginInitialReply(scope: Scope, requestId: string): string {
  const identity = initialIdentity(scope, 'request', requestId)
  const existing = initialReplies.get(identity)
  if (existing) return existing.key
  const key = `renderer-${++nextKey}`
  rendererRecorder.begin(key, {
    start: 'cold',
    checkout: 'existing',
    host: 'unknown',
    route: 'unknown',
    harness: 'unknown',
  })
  storeInitial(identity, key, performance.now() + DEADLINE_MS)
  return key
}

export function initialReplyAccepted(key: string): void {
  rendererRecorder.mark(key, 'local_accepted')
}

export function refuseInitialReply(scope: Scope, requestId: string): void {
  endInitial(initialIdentity(scope, 'request', requestId), 'launch_refused')
}

/** Only a newly created, canonical session may receive its own first-prompt timing. */
export function bindInitialReply(
  scope: Scope,
  requestId: string,
  sessionId: string,
  generation: number
): void {
  const identity = initialIdentity(scope, 'request', requestId)
  const reply = initialReplies.get(identity)
  if (!reply) return
  clearTimeout(reply.timer)
  initialReplies.delete(identity)
  storeInitial(initialIdentity(scope, 'session', sessionId, generation), reply.key, reply.deadline)
}

type OpenReply = {
  key: string
  sessionId: string
  generation: number
  cursor: bigint
  runId?: string
  userEventId?: string
  target?: ReplyPaintTarget
  timer: ReturnType<typeof setTimeout>
}

function payload(event: RuntimeEvent): Record<string, unknown> {
  return event.payload !== null && typeof event.payload === 'object'
    ? (event.payload as Record<string, unknown>)
    : {}
}

function replyText(event: RuntimeEvent): boolean {
  if (event.kind !== 'turn.assistant_delta' && event.kind !== 'turn.assistant_message') return false
  const text = payload(event).text
  return event.confidence !== 'untrusted_hint' && typeof text === 'string' && text.trim().length > 0
}

/** Only a new user event can establish the measured turn. Historical replies and status updates
 * cannot satisfy a submit, nor can a result summary without an assistant text event. */
export function createRendererFirstReply(
  onTarget: (target: ReplyPaintTarget | undefined) => void,
  recorder: FirstReplyRecorder = rendererRecorder
) {
  let pending: OpenReply | undefined
  const finish = () => {
    if (pending) clearTimeout(pending.timer)
    pending = undefined
    onTarget(undefined)
  }
  function fail(code: string): void {
    if (!pending) return
    recorder.fail(
      pending.key,
      code,
      pending.target
        ? 'first_visible_text'
        : pending.userEventId
          ? 'first_received_text'
          : 'user_input_received'
    )
    finish()
  }
  return {
    begin(input: {
      sessionId: string
      generation: number
      afterSequence: string
      dimensions: FirstReplyDimensions
    }): string | undefined {
      fail('superseded')
      const key = `renderer-${++nextKey}`
      let cursor: bigint
      try {
        cursor = BigInt(input.afterSequence)
        recorder.begin(key, input.dimensions)
      } catch {
        // An unmeasurable turn still sends normally.
        return undefined
      }
      pending = {
        key,
        sessionId: input.sessionId,
        generation: input.generation,
        cursor,
        timer: setTimeout(() => {
          if (pending?.key !== key) return
          recorder.timeout(key)
          finish()
        }, DEADLINE_MS),
      }
      return key
    },
    adoptInitial(scope: Scope, sessionId: string, generation: number): boolean {
      if (recorder !== rendererRecorder) return false
      const identity = initialIdentity(scope, 'session', sessionId, generation)
      const reply = initialReplies.get(identity)
      if (!reply) return false
      fail('superseded')
      clearTimeout(reply.timer)
      initialReplies.delete(identity)
      const key = reply.key
      pending = {
        key,
        sessionId,
        generation,
        cursor: 0n,
        timer: setTimeout(
          () => {
            if (pending?.key !== key) return
            recorder.timeout(key)
            finish()
          },
          Math.max(0, reply.deadline - performance.now())
        ),
      }
      return true
    },
    acceptingPaint(key: string): void {
      if (pending?.key === key) recorder.mark(key, 'local_accepted')
    },
    tracking: () => pending !== undefined && pending.target === undefined,
    /** The accepted stream is already ordered; only inspect the new suffix while awaiting text. */
    observe(events: readonly RuntimeEvent[]): boolean {
      const turn = pending
      if (!turn || turn.target) return false
      let first = events.length
      try {
        while (first > 0 && BigInt(events[first - 1]!.seq) > turn.cursor) first--
      } catch {
        fail('invalid_sequence')
        return false
      }
      for (const event of events.slice(first)) {
        if (event.runtimeSessionId !== turn.sessionId || event.generation !== turn.generation)
          continue
        // Every event in the suffix was already parsed above.
        turn.cursor = BigInt(event.seq)
        if (event.kind === 'turn.user_input') {
          if (turn.userEventId !== undefined) {
            fail('ambiguous_turn')
            return false
          }
          if (event.harnessRunId === undefined) {
            fail('unbound_turn')
            return false
          }
          turn.userEventId = event.eventId
          recorder.mark(turn.key, 'user_input_received')
          turn.runId = event.harnessRunId
          const launch = events.findLast(
            (item) => item.kind === 'run.created' && item.harnessRunId === turn.runId
          )
          if (launch) {
            const facts = payload(launch)
            recorder.describe(turn.key, {
              ...(typeof facts.harnessFamily === 'string' ? { harness: facts.harnessFamily } : {}),
              ...(typeof facts.modelId === 'string' ? { model: facts.modelId } : {}),
            })
          }
          continue
        }
        if (
          turn.userEventId !== undefined &&
          event.harnessRunId === turn.runId &&
          (event.kind === 'run.failed' ||
            (event.kind === 'turn.result' && payload(event).isError === true))
        ) {
          fail('provider_error')
          return false
        }
        if (
          turn.userEventId === undefined ||
          event.harnessRunId !== turn.runId ||
          !replyText(event)
        )
          continue
        recorder.mark(turn.key, 'first_received_text')
        turn.target = { userEventId: turn.userEventId, textEventId: event.eventId }
        onTarget(turn.target)
        return true
      }
      return false
    },
    painted(target: ReplyPaintTarget): void {
      if (
        pending?.target?.userEventId !== target.userEventId ||
        pending.target.textEventId !== target.textEventId
      )
        return
      recorder.mark(pending.key, 'first_visible_text')
      finish()
    },
    refused(key: string): void {
      if (pending?.key === key) fail('send_refused')
    },
    dispose: () => fail('view_closed'),
  }
}

/** The second animation frame gives the browser a paint opportunity after the first frame. */
export function afterRendererPaint(callback: () => void): () => void {
  if (typeof requestAnimationFrame !== 'function') return () => undefined
  let next: number | undefined
  const first = requestAnimationFrame(() => {
    next = requestAnimationFrame(callback)
  })
  return () => {
    cancelAnimationFrame(first)
    if (next !== undefined) cancelAnimationFrame(next)
  }
}

/** Wait for the exact rendered entry to intersect the transcript, then observe a paint. */
export function observeVisibleReply(
  root: HTMLElement,
  entryId: string,
  onPaint: () => void
): () => void {
  let element: HTMLElement | undefined
  let cancelPaint: (() => void) | undefined
  let intersect: IntersectionObserver | undefined
  let isIntersecting = typeof IntersectionObserver !== 'function'
  let mutations: MutationObserver | undefined
  const check = () => {
    if (cancelPaint) return
    cancelPaint = afterRendererPaint(() => {
      cancelPaint = undefined
      if (
        !isIntersecting ||
        document.visibilityState !== 'visible' ||
        !element?.isConnected ||
        !element.textContent?.trim() ||
        (typeof element.checkVisibility === 'function' &&
          !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
      )
        return
      const rect = element.getBoundingClientRect()
      const frame = root.getBoundingClientRect()
      if (
        rect.height > 0 &&
        rect.width > 0 &&
        rect.bottom > Math.max(0, frame.top) &&
        rect.top < Math.min(window.innerHeight, frame.bottom) &&
        rect.right > Math.max(0, frame.left) &&
        rect.left < Math.min(window.innerWidth, frame.right)
      )
        onPaint()
    })
  }
  const find = () => {
    element = Array.from(root.querySelectorAll<HTMLElement>('[data-entry-id][data-source]')).find(
      (node) => node.dataset.entryId === entryId
    )
    if (!element) return
    mutations?.disconnect()
    if (typeof IntersectionObserver === 'function') {
      intersect = new IntersectionObserver(
        (entries) => {
          isIntersecting = entries.some((entry) => entry.isIntersecting)
          if (isIntersecting) check()
        },
        { root }
      )
      intersect.observe(element)
    }
    check()
  }
  find()
  if (!element && typeof MutationObserver === 'function') {
    mutations = new MutationObserver(find)
    mutations.observe(root, { childList: true, subtree: true })
  }
  root.addEventListener('scroll', check, { passive: true })
  document.addEventListener('visibilitychange', check)
  return () => {
    mutations?.disconnect()
    intersect?.disconnect()
    cancelPaint?.()
    root.removeEventListener('scroll', check)
    document.removeEventListener('visibilitychange', check)
  }
}
