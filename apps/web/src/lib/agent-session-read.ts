import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'
import { isPiRuntimeSessionId } from '@adea-ai/types/dev-runtime-session-id'

/** A session Octy's durable agent runs on this machine: it belongs to the workspace, not a project. */
export type AgentSession = Readonly<{
  id: string
  displayName?: string
  lifecycle: string
  generation: number
  /** Present only on a project's own session, which Dev opens in its project instead. */
  projectId?: string
}>

export type AgentSessionRead = Readonly<{
  session: AgentSession
  events: readonly RuntimeEvent[]
  /** Whether older events exist beyond what this read kept. */
  truncated: boolean
}>

/** The most a read keeps; the newest events win. */
const HISTORY_LIMIT = 500

const sameScope = (left: Scope, right: Scope) =>
  left.accountId === right.accountId &&
  left.workspaceId === right.workspaceId &&
  left.runtimeNodeId === right.runtimeNodeId

/**
 * Asks the machine for one session by id. `dev.session.list` filtered to the id is the read that
 * needs no generation up front; a reply about another session or scope is refused.
 */
export async function readAgentSessionRecord(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  runtimeSessionId: string
): Promise<AgentSession> {
  const { executeChatCommand } = await import('@adea-ai/dev-view/chat/model')
  const page = await executeChatCommand<
    Readonly<{ items?: readonly (AgentSession & Readonly<{ scope?: Scope }>)[] }>
  >(
    runtime as DevRuntimeService,
    buildDevCommand({ operation: 'dev.session.list', scope, body: { runtimeSessionId, limit: 1 } })
  )
  const session = page?.items?.length === 1 ? page.items[0] : undefined
  if (
    !session ||
    session.id !== runtimeSessionId ||
    !session.scope ||
    !sameScope(session.scope, scope) ||
    !Number.isSafeInteger(session.generation)
  )
    throw new Error('AGENT_SESSION_UNAVAILABLE')
  return {
    id: session.id,
    lifecycle: session.lifecycle,
    generation: session.generation,
    ...(session.displayName ? { displayName: session.displayName } : {}),
    ...(session.projectId ? { projectId: session.projectId } : {}),
  }
}

/**
 * Reads a session and its newest transcript events for Dev's read-only view. It never attaches,
 * sends or changes anything: `dev.session.list` and `dev.session.history` only.
 */
export async function readAgentSession(
  runtime: Pick<DevRuntimeService, 'execute'>,
  scope: Scope,
  runtimeSessionId: string
): Promise<AgentSessionRead> {
  const session = await readAgentSessionRecord(runtime, scope, runtimeSessionId)
  const { readRuntimeEventHistory } = await import('@adea-ai/dev-view/chat/model')
  const page = await readRuntimeEventHistory({
    service: runtime as DevRuntimeService,
    scope,
    runtimeSessionId,
    generation: session.generation,
    limit: HISTORY_LIMIT,
  })
  // The page decoder already holds its events to ascending, contiguous sequence.
  return {
    session,
    events: page.items,
    truncated: page.nextCursor !== undefined || page.historyStart === 'retention_boundary',
  }
}

/**
 * The scope in which Dev shows `runtimeSessionId` in its Octy session view, or undefined when the
 * session is a project's own and opens through the project deep link instead.
 *
 * A Pi durable session (a lead turn or a child job, by its id grammar) belongs to the workspace:
 * Dev's project lists never contain it (the shell lists it only when named), so the project deep
 * link can only land on "Select a project". It always opens in the Octy session view, which reads
 * it and shows its own failure and retry; a runtime still binding is waited for first. Any other
 * id is read once to learn whether it has a project.
 */
export async function agentSessionScope(
  runtime: Pick<DevRuntimeService, 'execute' | 'preferenceScope' | 'state' | 'ready'>,
  runtimeSessionId: string
): Promise<Scope | undefined> {
  if (!runtime.preferenceScope?.() && runtime.ready) await runtime.ready.catch(() => undefined)
  const scope = runtime.preferenceScope?.()
  if (!scope) return undefined
  if (isPiRuntimeSessionId(runtimeSessionId)) return scope
  if (runtime.state().status !== 'ready') return undefined
  const session = await readAgentSessionRecord(runtime, scope, runtimeSessionId)
  return session.projectId ? undefined : scope
}

/**
 * The workspace session a Dev link names (`?view=dev&devSession=…`) when it is a Pi durable
 * session, which only the Octy session view can show; undefined for a project's own session.
 */
export function linkedAgentSessionId(href: string): string | undefined {
  const url = new URL(href)
  const sessionId = url.searchParams.get('devSession')
  return url.searchParams.get('view') === 'dev' && sessionId && isPiRuntimeSessionId(sessionId)
    ? sessionId
    : undefined
}
