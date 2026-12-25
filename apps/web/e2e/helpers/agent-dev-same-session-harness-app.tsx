import './harness.css'
import { Toolbar, ToolbarButton } from '@adea-ai/ui/components/ui/toolbar'
import { createSignal, Match, Switch } from 'solid-js'
import { render } from '@solidjs/web'
import type { AgentHqApiClient, ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { AgentTasks, type AgentTasksPort } from '@adea-ai/workspace-ui/agent-tasks'
import { DevSessionChat } from '../../src/components/dev-session-chat'
import { createDesktopChatModelHost } from '../../src/lib/desktop-chat-host'

/**
 * One RuntimeSession seen from Agent view and from Dev view (#1173). The real Agent view Tasks
 * sidebar lists the conversation's task; its "Open in Dev" hands the task's lead turn runtimeSessionId
 * to Dev exactly as the shell's openDevSession does (the `devSession` deep link). The real
 * DevSessionChat then opens that session as a chat, and Dev's terminal toggle swaps the chat for the
 * terminal surface on the same session. The Agent view port and the Dev runtime are in-page fakes
 * that record every call and refuse anything that would start work.
 */

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const projectId = '00000000-0000-4000-8000-000000000004'
const leadSessionId = '00000000-0000-4000-8000-000000000005'
const earlierSessionId = '00000000-0000-4000-8000-000000000006'
const childSessionId = '00000000-0000-4000-8000-000000000009'
const channelId = 'channel-octy'
/** The task the conversation's lead turns run for. */
const octyTask = {
  id: 'task-octy',
  title: 'Review the release notes',
  objective: 'Read the notes and flag anything missing.',
  lifecycleState: 'in_progress',
  priority: 'normal',
  conversation: { channelId },
  createdAt: '2026-11-11T10:00:00.000Z',
  updatedAt: '2026-11-11T10:00:00.000Z',
  version: 1,
} as never

const SESSION_NAMES = ['Lead turn session', 'Earlier turn session', 'Child job session']
const sessions: RuntimeSession[] = [leadSessionId, earlierSessionId, childSessionId].map(
  (id, index) => ({
    id,
    scope,
    projectId,
    repoId: '00000000-0000-4000-8000-000000000007',
    worktreeId: '00000000-0000-4000-8000-000000000008',
    displayName: SESSION_NAMES[index],
    lifecycle: 'active',
    archived: false,
    projection: 'structured',
    generation: 3,
    version: 2,
  })
)

const turn = (
  intentId: string,
  runtimeSessionId: string,
  dispatchId?: string
): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId: `message-${intentId}`,
  state: 'completed',
  availability: 'available',
  runtimeSessionId,
  ...(dispatchId ? { dispatchId } : {}),
})
const leadDispatchId = `dispatch_${'a'.repeat(32)}`

/** The lead's one child job, which runs in its own RuntimeSession on the machine. */
const child: ApiLeadTurnChild = {
  delegationId: 'delegation-reviewer',
  childExecutionId: 'exe_child',
  childAttemptId: 'att_child',
  runtimeSessionId: childSessionId,
  role: 'reviewer',
  state: 'completed',
  awaitingInput: false,
  stopRequested: false,
  acceptedAt: '2026-10-31T00:00:00Z',
  updatedAt: '2026-10-31T00:01:00Z',
  revision: 2,
  outcome: { state: 'completed', publication: { status: 'published' } },
}

const devCalls: string[] = []
const agentCalls: string[] = []
const refused: string[] = []

/** Dev reads only: listing and attaching to a session. Anything else would start or change work. */
const DEV_READS = new Set([
  'dev.project.list',
  'dev.session.list',
  'dev.session.events',
  'dev.session.followUps',
  'dev.session.steer.read',
  'dev.worktree.list',
  'dev.harness.runs',
])

const runtime: DevRuntimeService = {
  state: () => ({ status: 'ready' }),
  preferenceScope: () => scope,
  projection: async () => ({
    projects: [
      {
        id: projectId,
        repoIds: ['Repository'],
        branch: 'main',
        sessions: sessions.map((session) => ({
          id: session.id,
          title: session.displayName!,
          worktreeId: session.worktreeId,
          state: session.lifecycle,
          generation: session.generation,
        })),
      },
    ],
  }),
  capabilitySnapshot: async () => {
    throw new Error('Unexpected capability mutation')
  },
  execute: async (command: DevCommand) => {
    const steerSession =
      command.operation === 'dev.session.steer' && command.body.action === 'read'
        ? sessions.find(
            (session) =>
              session.id === command.body.runtimeSessionId &&
              session.generation === command.body.expectedGeneration
          )
        : undefined
    const observedOperation = steerSession ? 'dev.session.steer.read' : command.operation
    devCalls.push(observedOperation)
    let value: unknown
    if (command.operation === 'dev.session.list') value = { items: sessions }
    else if (command.operation === 'dev.project.list')
      value = {
        items: [
          { id: projectId, scope, repoIds: [sessions[0]!.repoId], lifecycle: 'ready', version: 1 },
        ],
      }
    else if (command.operation === 'dev.worktree.list')
      value = {
        items: [
          {
            id: sessions[0]!.worktreeId,
            scope,
            kind: 'primary',
            repoId: sessions[0]!.repoId,
            projectId,
            headRef: 'main',
            archived: false,
            generation: 1,
            version: 1,
          },
        ],
      }
    else if (command.operation === 'dev.harness.runs') value = { items: [] }
    else if (command.operation === 'dev.session.events')
      value = { resource: { generation: 3 }, fromSequence: '0' }
    else if (command.operation === 'dev.session.followUps') value = { items: [] }
    else if (steerSession)
      value = {
        schemaVersion: 1,
        runtimeSessionId: steerSession.id,
        generation: steerSession.generation,
        capability: { mode: 'unsupported', reason: 'no_active_run' },
        commands: [],
      }
    if (value === undefined || !DEV_READS.has(observedOperation)) {
      refused.push(command.operation)
      throw new Error(`Unexpected operation: ${command.operation}`)
    }
    return {
      schemaVersion: 1,
      requestId: command.requestId,
      operation: command.operation,
      ok: true,
      value,
      observedAt: '2026-10-31T00:00:00Z',
    } as never
  },
  streams: () => ({
    connect: () => ({ open: true, send: () => undefined, close: () => undefined }),
  }),
}

/**
 * Agent view's Tasks port: it may only read — which turns wait, the conversation's turns, the lead's events, the
 * lead's child jobs, and a child job's own run.
 */
const agentPort = new Proxy({} as AgentTasksPort, {
  get(_target, name) {
    // This read-only fixture has no device-local agent capability.
    if (name === 'then' || name === 'hasLocalAgent') return undefined
    if (name === 'leadTurnEvents')
      return (workspaceId: string, request: { dispatchId: string }) => {
        agentCalls.push('leadTurnEvents')
        if (workspaceId !== scope.workspaceId || request.dispatchId !== leadDispatchId)
          refused.push('leadTurnEvents')
        return { events: async () => ({ events: [], nextSeq: 0, complete: true }) }
      }
    if (name === 'leadSessionEvents')
      return (workspaceId: string, request: { runtimeSessionId: string }) => {
        agentCalls.push('leadSessionEvents')
        if (workspaceId !== scope.workspaceId || request.runtimeSessionId !== childSessionId)
          refused.push('leadSessionEvents')
        return { events: async () => ({ events: [], nextSeq: 0, complete: true }) }
      }
    return async (workspaceId: string, second: string) => {
      agentCalls.push(String(name))
      if (
        (name === 'getAwaitingLeadTurns' || name === 'getActiveLeadTurns') &&
        workspaceId === scope.workspaceId
      )
        return { leadTurns: [] }
      if (name === 'getFollowedLeadTurns' && workspaceId === scope.workspaceId)
        return { leadTurns: [], latest: [] }
      if (
        name === 'getChannelLeadTurns' &&
        workspaceId === scope.workspaceId &&
        second === channelId
      )
        return {
          leadTurns: [
            turn('intent-lead', leadSessionId, leadDispatchId),
            turn('intent-earlier', earlierSessionId),
          ],
        }
      if (
        name === 'getLeadTurnChildren' &&
        workspaceId === scope.workspaceId &&
        second === 'intent-lead'
      )
        return {
          childObservations: {
            availability: 'available',
            children: [child],
            totalChildren: 1,
            complete: true,
          },
        }
      refused.push(String(name))
      throw new Error(`Unexpected Agent view call: ${String(name)}`)
    }
  },
})

/** Dev's chat may not reach any hosted authority while it shows a session. */
const devClient = new Proxy({} as AgentHqApiClient, {
  get(_target, name) {
    if (name === 'then') return undefined
    return () => {
      refused.push(`client.${String(name)}`)
      throw new Error(`Unexpected client call: ${String(name)}`)
    }
  },
})

const host = createDesktopChatModelHost(runtime)
const [view, setView] = createSignal<'agent' | 'dev'>('agent')
const [devSession, setDevSession] = createSignal<string>()
const [surface, setSurface] = createSignal<'chat' | 'terminal'>('chat')
let terminalRequests = 0

render(
  () => (
    <main class="grid h-full grid-cols-2">
      <Switch>
        <Match when={view() === 'agent'}>
          <section aria-label="Agent view">
            <h1>Octy conversation</h1>
          </section>
          <AgentTasks
            client={agentPort}
            workspaceId={scope.workspaceId}
            channelId={channelId}
            tasks={{
              state: () => 'ready',
              list: () => [octyTask],
              refresh: () => undefined,
              complete: async () => {
                refused.push('completeTask')
              },
              reply: async () => {
                refused.push('reply')
              },
            }}
            // The shell's openDevSession: switch to Dev and deep-link the session.
            onOpenSession={(runtimeSessionId) => {
              setDevSession(runtimeSessionId)
              setSurface('chat')
              setView('dev')
            }}
            onClose={() => undefined}
          />
        </Match>
        <Match when={view() === 'dev' && devSession()}>
          {(sessionId) => (
            <section aria-label="Dev view" data-runtime-session-id={sessionId()}>
              <Toolbar aria-label="Session surface">
                <ToolbarButton
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSurface('chat')}
                >
                  Chat
                </ToolbarButton>
                <ToolbarButton
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSurface('terminal')}
                >
                  Terminal
                </ToolbarButton>
                <ToolbarButton
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setView('agent')}
                >
                  Back to Agent view
                </ToolbarButton>
              </Toolbar>
              <Switch>
                <Match when={surface() === 'chat'}>
                  <DevSessionChat
                    client={devClient}
                    runtime={runtime}
                    modelHost={host}
                    onSignIn={() => undefined}
                    temporary={false}
                    workspaceId={scope.workspaceId}
                    target={{ scope, projectId, runtimeSessionId: sessionId() }}
                    onShowTerminal={() => {
                      terminalRequests += 1
                      setSurface('terminal')
                    }}
                  />
                </Match>
                <Match when={surface() === 'terminal'}>
                  <p data-testid="terminal-surface" data-runtime-session-id={sessionId()}>
                    Terminal for {sessionId()}
                  </p>
                </Match>
              </Switch>
            </section>
          )}
        </Match>
      </Switch>
    </main>
  ),
  document.getElementById('harness-root')!
)

window.agentDevSameSession = {
  ids: { lead: leadSessionId, earlier: earlierSessionId, child: childSessionId },
  saveDraft: (runtimeSessionId: string, draft: string) =>
    host.setDraft(
      scope,
      {
        runtimeSessionId,
        generation: 3,
        scopeKey: `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`,
      },
      draft
    ),
  report: () => ({
    devCalls: [...devCalls],
    agentCalls: [...agentCalls],
    refused: [...refused],
    terminalRequests,
    conversations: host
      .get(scope)
      .project()
      .conversations.map((conversation) => ({
        runtimeSessionId: conversation.runtimeSessionId,
        draft: conversation.draft,
      })),
  }),
}

declare global {
  interface Window {
    agentDevSameSession: {
      ids: { lead: string; earlier: string; child: string }
      saveDraft(runtimeSessionId: string, draft: string): unknown
      report(): {
        devCalls: string[]
        agentCalls: string[]
        refused: string[]
        terminalRequests: number
        conversations: { runtimeSessionId: string; draft?: string }[]
      }
    }
  }
}
