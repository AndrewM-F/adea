import './harness.css'
import { createSignal, Show } from 'solid-js'
import { render } from '@solidjs/web'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { DevCommand, RuntimeEvent, RuntimeSession, Scope } from '@adea-ai/types/dev-runtime'
import { DevSessionChat } from '../../src/components/dev-session-chat'
import { createDesktopChatModelHost } from '../../src/lib/desktop-chat-host'

const scope: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const projectId = '00000000-0000-4000-8000-000000000004'
const firstId = '00000000-0000-4000-8000-000000000005'
const secondId = '00000000-0000-4000-8000-000000000006'
const calls: string[] = []
const runReads: Array<{ runtimeSessionId: string; limit: number }> = []
let closes = 0
let delayed = false
const heldLists: Array<{ resolve(): void; reject(error: unknown): void }> = []
let refuse = false
// What each launch asked the machine to start, as the runtime received it.
const launches: Record<string, unknown>[] = []
function discardHeldLists(): void {
  if (!delayed) return
  delayed = false
  for (const held of heldLists.splice(0)) {
    held.reject({
      ok: false,
      error: { code: 'unavailable', retryable: true, message: 'Selection changed.' },
    })
  }
}
const sessions: RuntimeSession[] = [firstId, secondId].map((id, index) => ({
  id,
  scope,
  projectId,
  repoId: '00000000-0000-4000-8000-000000000007',
  worktreeId: '00000000-0000-4000-8000-000000000008',
  displayName: index === 0 ? 'First canonical session' : 'Second canonical session',
  lifecycle: 'active',
  archived: false,
  projection: 'structured',
  generation: 3,
  version: 2,
}))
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
    calls.push(observedOperation)
    // Hold the session lists so the pending-attach window stays observable. A
    // newer target discards the held lists: a late attach must not replace it.
    if (command.operation === 'dev.session.list' && delayed) {
      await new Promise<void>((resolve, reject) => {
        heldLists.push({ resolve, reject })
      })
    }
    if (command.operation === 'dev.session.list' && refuse)
      return {
        ok: false,
        error: { code: 'unavailable', message: 'Refused', retryable: true },
      } as never
    let value: unknown = undefined
    if (command.operation === 'dev.session.list') {
      value = { items: sessions }
    } else if (command.operation === 'dev.project.list') {
      value = {
        items: [
          {
            id: projectId,
            scope,
            repoIds: [sessions[0]!.repoId],
            lifecycle: 'ready',
            version: 1,
          },
        ],
      }
    } else if (command.operation === 'dev.worktree.list') {
      // The shared sidebar's checkout row: the repository's primary record.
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
    } else if (command.operation === 'dev.session.create') {
      const created: RuntimeSession = {
        ...sessions[0]!,
        id: '00000000-0000-4000-8000-0000000000a1',
        displayName: 'Launched session',
        generation: 1,
        version: 1,
      }
      sessions.push(created)
      value = created
    } else if (command.operation === 'dev.session.get') {
      const id = (command.body as { runtimeSessionId?: string }).runtimeSessionId
      value = sessions.find((session) => session.id === id)
    } else if (command.operation === 'dev.session.launchHarness') {
      launches.push({ ...(command.body as Record<string, unknown>) })
      value = {
        id: '00000000-0000-4000-8000-0000000000b1',
        scope,
        runtimeSessionId: '00000000-0000-4000-8000-0000000000a1',
        installationId: String((command.body as Record<string, unknown>).harnessInstallationId),
        agentProfile: { id: 'p', version: 1, displayName: 'p', capabilityPolicyVersion: 1 },
        state: 'starting',
        generation: 1,
        version: 1,
      }
    } else if (command.operation === 'dev.harness.inventory') {
      // What this machine can launch: Claude Code with two models, opencode with none, and Codex with
      // two models that each advertise their own reasoning levels.
      value = {
        scope,
        items: [
          {
            id: '00000000-0000-4000-8000-000000000009',
            scope,
            family: 'claude-code',
            displayName: 'Claude Code',
            acpAvailability: 'available',
            eligibility: { eligible: true, blockers: [] },
            models: [
              { id: 'opus', displayName: 'Opus', capabilities: [] },
              { id: 'sonnet', displayName: 'Sonnet', capabilities: [] },
            ],
          },
          {
            id: '00000000-0000-4000-8000-00000000000a',
            scope,
            family: 'opencode',
            displayName: 'OpenCode',
            acpAvailability: 'available',
            eligibility: { eligible: true, blockers: [] },
            models: [],
          },
          {
            // Codex lists each model with the reasoning levels that model advertises.
            id: '00000000-0000-4000-8000-00000000000b',
            scope,
            family: 'codex',
            displayName: 'Codex',
            acpAvailability: 'unavailable',
            eligibility: { eligible: true, blockers: [] },
            models: [
              {
                id: 'gpt-big',
                displayName: 'GPT Big',
                capabilities: ['effort:low', 'effort:high', 'effort:max', 'effort:ultra'],
              },
              {
                id: 'gpt-small',
                displayName: 'GPT Small',
                capabilities: ['effort:low', 'effort:high'],
              },
            ],
          },
        ],
        freshness: [],
        observedAt: '2026-09-26T00:00:00Z',
      }
    } else if (command.operation === 'dev.harness.runs') {
      const { runtimeSessionId, limit } = command.body as {
        runtimeSessionId: string
        limit: number
      }
      runReads.push({ runtimeSessionId, limit })
      value = { items: [] }
    } else if (command.operation === 'dev.session.events') {
      value = { resource: { generation: 3 }, fromSequence: '0' }
    } else if (steerSession) {
      value = {
        schemaVersion: 1,
        runtimeSessionId: steerSession.id,
        generation: steerSession.generation,
        capability: { mode: 'unsupported', reason: 'no_active_run' },
        commands: [],
      }
    }
    if (!value) throw new Error(`Unexpected operation: ${command.operation}`)
    return {
      schemaVersion: 1,
      requestId: command.requestId,
      operation: command.operation,
      ok: true,
      value,
      observedAt: '2026-09-26T00:00:00Z',
    } as never
  },
  streams: () => ({
    connect: () => ({
      open: true,
      send: () => undefined,
      close: () => {
        closes += 1
      },
    }),
  }),
}
const host = createDesktopChatModelHost(runtime)
const client = {
  // No readable workspace: a launch decides on this machine, from what it holds.
  getWorkspace: () =>
    Promise.reject(new Error('A Dev session chat must not depend on onboarding authorities')),
  // The workspace names no direct-session model, so a launch leaves the model to the harness.
  getWorkspaceModelDefaults: async () => ({ availability: 'available', defaults: null }),
} as unknown as AgentHqApiClient
const [mounted, setMounted] = createSignal(true)
const [selected, setSelected] = createSignal(firstId)
let terminalRequests = 0
const root = document.getElementById('harness-root')!
render(
  () => (
    <Show when={mounted()} fallback={<p>Terminal surface</p>}>
      <DevSessionChat
        client={client}
        runtime={runtime}
        modelHost={host}
        onSignIn={() => undefined}
        temporary={false}
        workspaceId={scope.workspaceId}
        target={{ scope, projectId, runtimeSessionId: selected() }}
        onShowTerminal={() => {
          terminalRequests += 1
        }}
      />
    </Show>
  ),
  root
)

window.desktopRuntimeChatHarness = {
  unmount: () => setMounted(false),
  remount: () => setMounted(true),
  delayNextAttach: () => {
    delayed = true
  },
  resolveAttach: () => {
    delayed = false
    for (const held of heldLists.splice(0)) held.resolve()
  },
  refuseAttach: (value: boolean) => {
    refuse = value
  },
  selectFirst: () => {
    // A newer target supersedes the held attach: discard it and let this
    // target attach immediately.
    discardHeldLists()
    setSelected(firstId)
  },
  selectSecond: () => setSelected(secondId),
  // setDraft drops the write unless the identity's scopeKey matches the host's
  // scopeKey(scope) — the exact value chatDraftScopeKey builds in
  // packages/dev-view/src/chat/draft.ts and the real composer passes.
  saveDraft: (draft: string) =>
    host.setDraft(
      scope,
      {
        runtimeSessionId: firstId,
        generation: 3,
        scopeKey: `${scope.accountId}\u0000${scope.workspaceId}\u0000${scope.runtimeNodeId}`,
      },
      draft
    ),
  // The person's first message reaches the model, as the transcript stream delivers it.
  recordFirstPrompt: (text: string) => {
    const session = sessions.find((item) => item.id === firstId)!
    const prompt: RuntimeEvent = {
      schemaVersion: 1,
      eventId: 'first-prompt',
      runtimeSessionId: firstId,
      generation: 3,
      seq: '1',
      occurredAt: '2026-09-26T00:00:00.000Z',
      receivedAt: '2026-09-26T00:00:00.000Z',
      source: 'host',
      sourceEventId: 'first-prompt',
      confidence: 'authoritative',
      classification: 'workspace_metadata',
      kind: 'turn.user_input',
      payload: { text },
    }
    host.get(scope).remember(session, [prompt])
  },
  report: () => ({
    calls: [...calls],
    runReads: [...runReads],
    launches: launches.map((launch) => ({ ...launch })),
    closes,
    terminalRequests,
    draft: host
      .get(scope)
      .project()
      .conversations.find((conversation) => conversation.runtimeSessionId === firstId)?.draft,
  }),
}
declare global {
  interface Window {
    desktopRuntimeChatHarness: {
      unmount(): void
      remount(): void
      delayNextAttach(): void
      resolveAttach(): void
      refuseAttach(value: boolean): void
      selectFirst(): void
      selectSecond(): void
      saveDraft(draft: string): unknown
      recordFirstPrompt(text: string): void
      report(): {
        calls: string[]
        runReads: Array<{ runtimeSessionId: string; limit: number }>
        launches: Record<string, unknown>[]
        closes: number
        terminalRequests: number
        draft?: string
      }
    }
  }
}
