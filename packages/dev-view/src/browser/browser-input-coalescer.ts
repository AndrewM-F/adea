/*
 * The browser pane's input queue. Pointer moves and wheel deltas are coalesced and sent once per
 * display frame; a press, a release, a key, pasted text or a popover choice is never dropped or
 * reordered, and it goes out at once together with whatever was queued before it. Each send is
 * one `batch` input frame with its own sequence number, which the lane echoes on the first video
 * frame that shows it (latency, scroll reconciliation).
 */

/** Modifier bits as CDP numbers them: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export type PaneModifiers = number

export type PaneInputEvent =
  | Readonly<{ t: 'move'; x: number; y: number; b: number; m: PaneModifiers }>
  | Readonly<{
      t: 'down' | 'up'
      x: number
      y: number
      button: 0 | 1 | 2
      b: number
      n: number
      m: PaneModifiers
    }>
  | Readonly<{ t: 'wheel'; x: number; y: number; dx: number; dy: number; m: PaneModifiers }>
  | Readonly<{
      t: 'key'
      type: 'down' | 'up'
      key: string
      code: string
      kc: number
      text?: string
      m: PaneModifiers
      loc: number
    }>
  | Readonly<{ t: 'text'; text: string }>
  | Readonly<{ t: 'compose'; text: string }>
  | Readonly<{ t: 'sign-in'; id: string; username: string; password: string }>
  | Readonly<{ t: 'copy'; id: number; cut: boolean }>
  | Readonly<{ t: 'popup'; id: string; choice: Readonly<{ index: number } | { value: string }> }>

export type PaneInputBatch = Readonly<{ kind: 'batch'; seq: number; events: PaneInputEvent[] }>

/** The lane refuses a batch of more events than this (lane-input.ts). */
export const PANE_BATCH_EVENTS_MAX = 64
/** Moves and wheels are sent at most this often: one batch per 60 Hz frame on any display. */
export const PANE_CONTINUOUS_FLUSH_MS = 16

/** Most UTF-8 bytes of text one input carries: the lane refuses a batch over 4,096 bytes. */
const PASTE_PART_BYTES = 3_000
/** Parts one paste may send: the lane takes 240 inputs a second. */
const PASTE_PARTS_MAX = 160

/** Pasted text as the parts the lane takes one by one; `cut` when it was too long for all of it. */
export function pasteParts(text: string): Readonly<{ parts: string[]; cut: boolean }> {
  const parts: string[] = []
  let start = 0
  let at = 0
  let bytes = 0
  while (at < text.length) {
    const point = text.codePointAt(at)!
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
    if (bytes + size > PASTE_PART_BYTES) {
      parts.push(text.slice(start, at))
      if (parts.length === PASTE_PARTS_MAX) return { parts, cut: true }
      start = at
      bytes = 0
    }
    bytes += size
    at += point < 0x10000 ? 1 : 2
  }
  if (start < text.length) parts.push(text.slice(start))
  return { parts, cut: false }
}

const continuous = (event: PaneInputEvent) => event.t === 'move' || event.t === 'wheel'

/**
 * Adds `event` to `queue`, folding it into the last queued event when both are moves (the newer
 * position wins) or both are wheels with the same modifiers (deltas add up, the newer position
 * wins). Anything else, or anything after a discrete event, is appended: order is kept.
 */
export function coalesceInto(queue: PaneInputEvent[], event: PaneInputEvent): void {
  const last = queue.at(-1)
  if (last && last.t === 'move' && event.t === 'move' && last.b === event.b && last.m === event.m) {
    queue[queue.length - 1] = event
    return
  }
  if (last && last.t === 'wheel' && event.t === 'wheel' && last.m === event.m) {
    queue[queue.length - 1] = { ...event, dx: last.dx + event.dx, dy: last.dy + event.dy }
    return
  }
  queue.push(event)
}

export type InputCoalescer = Readonly<{
  push(event: PaneInputEvent): void
  /** Sends everything queued now. */
  flush(): void
  dispose(): void
}>

export function createInputCoalescer(options: {
  send: (batch: PaneInputBatch) => void
  /** Runs `run` at the next display frame; returns a cancel. */
  schedule: (run: () => void) => () => void
  now?: () => number
  maxEvents?: number
}): InputCoalescer {
  const now = options.now ?? (() => performance.now())
  const maxEvents = options.maxEvents ?? PANE_BATCH_EVENTS_MAX
  let queue: PaneInputEvent[] = []
  let seq = 0
  let cancel: (() => void) | undefined
  let lastFlushAt = Number.NEGATIVE_INFINITY
  let disposed = false

  const flush = () => {
    cancel?.()
    cancel = undefined
    if (queue.length === 0) return
    const events = queue
    queue = []
    lastFlushAt = now()
    for (let start = 0; start < events.length; start += maxEvents) {
      seq += 1
      options.send({ kind: 'batch', seq, events: events.slice(start, start + maxEvents) })
    }
  }

  const frame = () => {
    cancel = undefined
    if (disposed) return
    // A display faster than 60 Hz would send more batches than the lane needs: wait a frame.
    if (now() - lastFlushAt < PANE_CONTINUOUS_FLUSH_MS) {
      cancel = options.schedule(frame)
      return
    }
    flush()
  }

  return {
    push(event) {
      if (disposed) return
      coalesceInto(queue, event)
      if (!continuous(event)) {
        flush()
        return
      }
      if (!cancel) cancel = options.schedule(frame)
    },
    flush,
    dispose() {
      disposed = true
      cancel?.()
      cancel = undefined
      queue = []
    },
  }
}
