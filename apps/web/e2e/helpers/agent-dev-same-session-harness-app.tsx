import '../../src/start/globals.css'
import { Button } from '@adea-ai/ui/components/ui/button'
import { createSignal, Match, Switch } from 'solid-js'
import { render } from 'solid-js/web'
import type { AgentHqApiClient, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { AgentThreads, type AgentThreadsPort } from '@adea-ai/workspace-ui/agent-threads'
import { DevSessionChat } from '../../src/components/dev-session-chat'
import { createDesktopChatModelHost } from '../../src/lib/desktop-chat-host'

/**
 * One RuntimeSession seen from Agent view and from Dev view (#1173). The real Agent view Threads
 * sidebar lists the conversation's lead turns; its "Open in Dev" hands the turn's runtimeSessionId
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
const channelId = 'channel-octy'

const sessions: RuntimeSession[] = [leadSessionId, earlierSessionId].map((id, index) => ({
  id,
  scope,
  projectId,
  repoId: '00000000-0000-4000-8000-000000000007',
  worktreeId: '00000000-0000-4000-8000-000000000008',
  displayName: index === 0 ? 'Lead turn session' : 'Earlier turn session',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 2,
}))

const turn = (intentId: string, runtimeSessionId: string): ApiLeadTurnStatus => ({
  schemaVersion: 'adea-lead-turn/v1',
  intentId,
  messageId: `message-${intentId}`,
  state: 'completed',
  availability: 'available',
  runtimeSessionId,
})

const devCalls: string[] = []
const agentCalls: string[] = []
const refused: string[] = []

/** Dev reads only: listing and attaching to a session. Anything else would start or change work. */
const DEV_READS = new Set([
  'dev.project.list',
  'dev.session.list',
  'dev.session.events',
  'dev.session.followUps',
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
    devCalls.push(command.operation)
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
    if (value === undefined || !DEV_READS.has(command.operation)) {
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

/** Agent view's Threads port: it may only read the conversation's turns. */
const agentPort = new Proxy({} as AgentThreadsPort, {
  get(_target, name) {
    if (name === 'then') return undefined
    return async (workspaceId: string, channel: string) => {
      agentCalls.push(String(name))
      if (
        name !== 'getChannelLeadTurns' ||
        workspaceId !== scope.workspaceId ||
        channel !== channelId
      ) {
        refused.push(String(name))
        throw new Error(`Unexpected Agent view call: ${String(name)}`)
      }
      return {
        leadTurns: [turn('intent-lead', leadSessionId), turn('intent-earlier', earlierSessionId)],
      }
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
          <AgentThreads
            client={agentPort}
            workspaceId={scope.workspaceId}
            channelId={channelId}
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
              <div role="toolbar" aria-label="Session surface">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSurface('chat')}
                >
                  Chat
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setSurface('terminal')}
                >
                  Terminal
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setView('agent')}>
                  Back to Agent view
                </Button>
              </div>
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
  ids: { lead: leadSessionId, earlier: earlierSessionId },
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
      ids: { lead: string; earlier: string }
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
