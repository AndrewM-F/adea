import type { RuntimeEvent } from '@adea-ai/types/dev-runtime'

/**
 * Runtime bookkeeping the chat never draws: a session or run starting, becoming ready, resuming or
 * finishing, a stop being asked for, the queue, usage and command lists changing. They are facts for
 * the runtime and the chat's own status (Working, Stop, Context), not lines for the person to read.
 * Failures, cancellations and disconnects still show, since they explain a turn that did not finish.
 */
const HIDDEN_KINDS: ReadonlySet<RuntimeEvent['kind']> = new Set<RuntimeEvent['kind']>([
  'queue.updated',
  'session.created',
  'session.starting',
  'session.ready',
  'session.resumed',
  'session.completed',
  'run.created',
  'run.starting',
  'run.ready',
  'run.resumed',
  'run.completed',
  'run.cancel_requested',
  'run.settings_observed',
  'usage.observed',
  'commands.available',
  // The host saying it follows the harness's own session: what chat draws is that session.
  'terminal.transcript_reference',
])

/** Whether the chat leaves this event kind out of the transcript (and out of its search). */
export function isHiddenChatEventKind(kind: string): boolean {
  return HIDDEN_KINDS.has(kind as RuntimeEvent['kind'])
}

/** A run's end and the session end the host writes with it, which says the same in its words. */
const RUN_END_SESSION_KIND: Readonly<Record<string, string>> = {
  'run.failed': 'session.failed',
  'run.cancelled': 'session.cancelled',
  'run.disconnected': 'session.disconnected',
}

type LifecycleItem = Readonly<{
  id: string
  kind: string
  event?: Readonly<{ harnessRunId?: string; payload?: unknown }>
}>

function runOf(item: LifecycleItem): string | undefined {
  const payload = item.event?.payload
  const fromPayload =
    payload !== null && typeof payload === 'object'
      ? (payload as { harnessRunId?: unknown }).harnessRunId
      : undefined
  return typeof fromPayload === 'string' ? fromPayload : item.event?.harnessRunId
}

/**
 * The run end facts (`run.disconnected`, …) whose session end of the same outcome for the same run
 * is in the window: the person reads that one ("Session disconnected"), once, and never the run's
 * own fact above it. A run end with no session end beside it still shows, in words.
 */
export function runEndsToldBySession(items: readonly LifecycleItem[]): ReadonlySet<string> {
  const told = new Set<string>()
  for (const item of items) {
    if (!item.kind.startsWith('session.')) continue
    const run = runOf(item)
    if (run) told.add(`${run}\u0000${item.kind}`)
  }
  const hidden = new Set<string>()
  for (const item of items) {
    const sessionKind = Object.hasOwn(RUN_END_SESSION_KIND, item.kind)
      ? RUN_END_SESSION_KIND[item.kind]
      : undefined
    const run = sessionKind ? runOf(item) : undefined
    if (run && told.has(`${run}\u0000${sessionKind}`)) hidden.add(item.id)
  }
  return hidden
}

/**
 * The pairing `runEndsToldBySession` matches on, for one item: a session end and the run end it
 * tells share a key. Anything else has none. An incremental fold folds items that share a key
 * together, so the pairing is never split.
 */
export function runEndLinkKey(item: LifecycleItem): string | undefined {
  const sessionKind = item.kind.startsWith('session.')
    ? item.kind
    : Object.hasOwn(RUN_END_SESSION_KIND, item.kind)
      ? RUN_END_SESSION_KIND[item.kind]
      : undefined
  if (sessionKind === undefined) return undefined
  const run = runOf(item)
  return run ? `${run}\u0000${sessionKind}` : undefined
}

/**
 * A lifecycle or status kind in words, for one the chat has no title for: `run.disconnected`
 * reads "Run disconnected". The wire name itself is never shown.
 */
export function lifecycleKindWords(kind: string): string {
  const words = kind.replace(/[._]+/g, ' ').trim()
  return words === '' ? 'Update' : words.charAt(0).toUpperCase() + words.slice(1)
}
