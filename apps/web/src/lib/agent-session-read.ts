import { buildDevCommand } from '@adea-ai/dev-view/browser'
import { executeChatCommand, readRuntimeEventHistory } from '@adea-ai/dev-view/chat/model'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { RuntimeEvent, Scope } from '@adea-ai/types/dev-runtime'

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
