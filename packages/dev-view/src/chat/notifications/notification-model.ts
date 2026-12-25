import type { HarnessRun, RuntimeSession } from '@adea-ai/types/dev-runtime'

export type ChatNotificationKind = 'awaiting_input' | 'awaiting_approval' | 'completed' | 'failed'

export type ChatNotification = Readonly<{
  id: string
  kind: ChatNotificationKind
  runtimeSessionId: string
  title: string
  body: string
  generation: number
}>

/**
 * A run as the person is told about it. A run that waits for its next message and one that asks
 * something are both `awaiting_input`; `turn` says how the last turn ended for the first.
 */
export type NotifiedRun = HarnessRun & Readonly<{ turn?: 'finished' | 'stopped' }>

export type ChatNotificationInput = Readonly<{
  currentRuns: readonly NotifiedRun[]
  previousRuns: readonly NotifiedRun[]
  sessions: readonly RuntimeSession[]
  focusedSessionId?: string
  windowFocused: boolean
  /** A background terminal owns attention while its session is active. */
  authoritySessionId?: string
  /** The kinds the person turned on; absent means all of them. */
  enabledKinds?: ReadonlySet<ChatNotificationKind>
}>

/** Scan disjoint PEM spans without retrying a body match at each opening delimiter. */
function redactPemBlocks(value: string): string {
  const parts: string[] = []
  let cursor = 0
  while (true) {
    const begin = value.indexOf('-----BEGIN ', cursor)
    if (begin === -1) {
      parts.push(value.slice(cursor))
      return parts.join('')
    }
    parts.push(value.slice(cursor, begin), '[secret redacted]')
    const openingLabel = begin + '-----BEGIN '.length
    const openingEnd = value.indexOf('-', openingLabel)
    if (openingEnd <= openingLabel || !value.startsWith('-----', openingEnd)) return parts.join('')
    const label = value.slice(openingLabel, openingEnd)
    const end = value.indexOf('-----END ', openingEnd + 5)
    // Incomplete or malformed blocks fail closed instead of exposing their contents.
    if (end === -1) return parts.join('')
    const labelStart = end + '-----END '.length
    const closing = value.indexOf('-', labelStart)
    if (
      closing <= labelStart ||
      !value.startsWith('-----', closing) ||
      value.slice(labelStart, closing) !== label
    )
      return parts.join('')
    cursor = closing + 5
  }
}

function safeTitle(session: RuntimeSession | undefined, sessionId: string): string {
  const title = session?.displayName?.trim()
  if (!title) return `Conversation ${sessionId.slice(0, 8)}`
  return redactPemBlocks(title)
    .replace(/\b(?:token|secret|password)[-_:=][^\s]+/gi, '[secret redacted]')
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s`"']+/g, '[private path]')
    .slice(0, 120)
}

function notificationFor(
  run: HarnessRun,
  session: RuntimeSession | undefined,
  kind: ChatNotificationKind
): ChatNotification {
  const labels: Record<ChatNotificationKind, string> = {
    awaiting_input: 'Conversation needs your input',
    awaiting_approval: 'Conversation needs approval',
    completed: 'Conversation completed',
    failed: 'Conversation hit an error',
  }
  return {
    id: `${run.id}:${run.version}:${kind}`,
    kind,
    runtimeSessionId: run.runtimeSessionId,
    title: safeTitle(session, run.runtimeSessionId),
    body: labels[kind],
    generation: run.generation,
  }
}

/** What the person is told of a run that just changed state, if anything. */
function kindOf(run: NotifiedRun, before: NotifiedRun): ChatNotificationKind | undefined {
  switch (run.state) {
    case 'awaiting_input':
      if (run.turn === undefined) return 'awaiting_input'
      // A harness that just started waits for its first message; a stopped turn was the person's.
      return run.turn === 'stopped' || before.state === 'starting' ? undefined : 'completed'
    case 'completed':
      // Its last turn was already told as finished; now only its program ended.
      return before.turn === undefined ? 'completed' : undefined
    case 'awaiting_approval':
    case 'failed':
      return run.state
    default:
      return undefined
  }
}

/**
 * Derive desktop notification intents from a canonical before/after run
 * snapshot. The caller owns focus and delivery; this function retains no
 * watcher state and emits no prompt, tool, credential, or path content.
 */
export function deriveChatNotifications(input: ChatNotificationInput): readonly ChatNotification[] {
  const previous = new Map(input.previousRuns.map((run) => [run.id, run]))
  const sessions = new Map(input.sessions.map((session) => [session.id, session]))
  const notifications: ChatNotification[] = []
  if (input.windowFocused && input.focusedSessionId !== undefined) return notifications
  for (const run of input.currentRuns) {
    const before = previous.get(run.id)
    if (!before || before.state === run.state) continue
    if (run.runtimeSessionId === input.authoritySessionId) continue
    const kind = kindOf(run, before)
    if (kind && (input.enabledKinds === undefined || input.enabledKinds.has(kind)))
      notifications.push(notificationFor(run, sessions.get(run.runtimeSessionId), kind))
  }
  return notifications
}

export type DesktopNotificationSink = (notification: ChatNotification) => void

/** Deliver derived intents to an injected desktop bridge without storing them. */
export function publishChatNotifications(
  input: ChatNotificationInput,
  sink: DesktopNotificationSink
): number {
  const notifications = deriveChatNotifications(input)
  for (const notification of notifications) sink(notification)
  return notifications.length
}
