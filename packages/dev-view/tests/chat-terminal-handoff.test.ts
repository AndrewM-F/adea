// Continue in CLI: the model stops the session's structured run, closes a structured connection
// still open, waits for the host to see both gone, then reopens the conversation in a new terminal
// (`attachTerminal` + `resumeFromHarnessRunId`) and names that terminal.
import { describe, expect, test } from 'bun:test'

import type {
  AcpConnection,
  DevErrorCode,
  DevReply,
  HarnessRun,
  RuntimeSession,
  Scope,
} from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import { createChatConversationModel } from '../src/chat/model'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION_ID = '00000000-0000-4000-8000-000000000010'

type Call = { operation: string; body: Record<string, unknown>; idempotencyKey?: string }

const reply = (operation: string, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation,
    requestId: 'request-1',
    ok: true,
    value,
    observedAt: '2026-12-01T00:00:00.000Z',
  }) as DevReply

const refusal = (operation: string, code: DevErrorCode): DevReply =>
  ({
    schemaVersion: 1,
    operation,
    requestId: 'request-1',
    ok: false,
    error: { code, retryable: false, message: `refused: ${code}` },
    observedAt: '2026-12-01T00:00:00.000Z',
  }) as DevReply

/** A host with one session whose structured run `run-chat` holds a conversation. */
function host(
  options: {
    runState?: HarnessRun['state']
    /** A structured connection open at the start; cancel closes it unless `cancelKeepsLane`. */
    laneOpen?: boolean
    cancelKeepsLane?: boolean
    /** The run keeps working after a stop (a harness that ignores it). */
    cancelIgnored?: boolean
    cancelRefusal?: DevErrorCode
    launchRefusals?: DevErrorCode[]
    terminalRun?: boolean
  } = {}
) {
  const calls: Call[] = []
  let generation = 1
  let runState: HarnessRun['state'] = options.runState ?? 'working'
  let lane: AcpConnection['state'] = options.laneOpen === false ? 'closed' : 'ready'
  let launched: HarnessRun | undefined
  const refusals = [...(options.launchRefusals ?? [])]
  const agentProfile = { id: 'profile-1', version: 1, displayName: 'Agent' }
  const chatRun = (): HarnessRun =>
    ({
      id: 'run-chat',
      scope: SCOPE,
      runtimeSessionId: SESSION_ID,
      installationId: 'inst-claude',
      agentProfile,
      modelId: 'claude-sonnet',
      effort: 'high',
      ...(options.terminalRun ? { terminalId: 'term-0', terminalGeneration: 1 } : {}),
      nativeConversationId: '11111111-1111-4111-8111-111111111111',
      state: runState,
      generation: 1,
      version: 1,
    }) as HarnessRun
  const session = (): RuntimeSession => ({
    id: SESSION_ID,
    scope: SCOPE,
    projectId: 'project-1',
    repoId: 'repo-1',
    worktreeId: 'worktree-1',
    lifecycle: 'active',
    archived: false,
    projection: 'structured',
    generation,
    version: generation,
    ...(launched
      ? { activeHarnessRunId: launched.id }
      : runState === 'working'
        ? { activeHarnessRunId: 'run-chat' }
        : {}),
  })
  const connection = (): AcpConnection =>
    ({
      id: 'acp-1',
      scope: SCOPE,
      runtimeSessionId: SESSION_ID,
      harnessInstallationId: 'inst-claude',
      state: lane,
      generation: 4,
    }) as AcpConnection
  const service: DevRuntimeService = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => ({
      scope: SCOPE,
      granted: [],
      unavailable: [],
      channelGeneration: 1,
      observedAt: '',
    }),
    execute: async (command) => {
      const { operation } = command
      const body = command.body as Record<string, unknown>
      if (operation === 'dev.project.list')
        return reply(operation, {
          items: [
            { id: 'project-1', scope: SCOPE, repoIds: ['repo-1'], lifecycle: 'ready', version: 1 },
          ],
        })
      calls.push({
        operation,
        body,
        ...(command.idempotencyKey ? { idempotencyKey: command.idempotencyKey } : {}),
      })
      switch (operation) {
        case 'dev.session.list':
          return reply(operation, { items: [session()] })
        case 'dev.session.get':
          return reply(operation, session())
        case 'dev.harness.runs':
          return reply(operation, { items: launched ? [launched, chatRun()] : [chatRun()] })
        case 'dev.harness.acpConnections':
          return reply(operation, {
            items: body.state === undefined || body.state === lane ? [connection()] : [],
          })
        case 'dev.harness.acpClose':
          lane = 'closed'
          return reply(operation, connection())
        case 'dev.session.cancelHarness':
          if (options.cancelRefusal) {
            if (options.cancelRefusal === 'already_completed') runState = 'completed'
            return refusal(operation, options.cancelRefusal)
          }
          if (options.cancelIgnored) return reply(operation, chatRun())
          // The host's stop: the run ends, its connection closes, the session moves on.
          runState = 'cancelled'
          if (!options.cancelKeepsLane) lane = 'closed'
          generation += 1
          return reply(operation, chatRun())
        case 'dev.session.launchHarness': {
          const refused = refusals.shift()
          if (refused) return refusal(operation, refused)
          launched = {
            ...chatRun(),
            id: 'run-cli',
            state: 'working',
            terminalId: 'term-9',
            terminalGeneration: 1,
          } as HarnessRun
          return reply(operation, launched)
        }
        default:
          throw new Error(`unexpected ${operation}`)
      }
    },
  }
  return { calls, service }
}

const launchesOf = (calls: readonly Call[]) =>
  calls.filter((call) => call.operation === 'dev.session.launchHarness')
const fastWait = { handoffWait: { timeoutMs: 20, intervalMs: 1 } }

describe('handoffToTerminal', () => {
  test('stops the structured run, then reopens its conversation in a new terminal', async () => {
    const { calls, service } = host()
    const model = createChatConversationModel(service, SCOPE, fastWait)
    const handoff = await model.handoffToTerminal(SESSION_ID, 'run-chat')
    expect(calls.find((call) => call.operation === 'dev.session.cancelHarness')?.body).toEqual({
      runtimeSessionId: SESSION_ID,
      expectedGeneration: 1,
      harnessRunId: 'run-chat',
    })
    // The stop closed the connection itself: nothing else is closed.
    expect(calls.map((call) => call.operation)).not.toContain('dev.harness.acpClose')
    const launches = launchesOf(calls)
    expect(launches).toHaveLength(1)
    // The same harness, profile, model and level, in a terminal, at the new generation.
    expect(launches[0]?.body).toEqual({
      runtimeSessionId: SESSION_ID,
      expectedGeneration: 2,
      agentProfileId: 'profile-1',
      agentProfileVersion: 1,
      harnessInstallationId: 'inst-claude',
      modelId: 'claude-sonnet',
      effort: 'high',
      attachTerminal: true,
      resumeFromHarnessRunId: 'run-chat',
    })
    expect(handoff.harnessRunId).toBe('run-cli')
    expect(handoff.terminalId).toBe('term-9')
    expect(handoff.conversation.activeHarnessRunId).toBe('run-cli')
  })

  test('uses the session’s active run when none is named', async () => {
    const { calls, service } = host()
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToTerminal(SESSION_ID)
    expect(launchesOf(calls)[0]?.body.resumeFromHarnessRunId).toBe('run-chat')
  })

  test('an ended run is not stopped again, and the connection it left open is closed', async () => {
    const { calls, service } = host({ runState: 'disconnected' })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    const handoff = await model.handoffToTerminal(SESSION_ID, 'run-chat')
    const operations = calls.map((call) => call.operation)
    expect(operations).not.toContain('dev.session.cancelHarness')
    expect(calls.find((call) => call.operation === 'dev.harness.acpClose')?.body).toEqual({
      acpConnectionId: 'acp-1',
      expectedGeneration: 4,
    })
    expect(operations.indexOf('dev.harness.acpClose')).toBeLessThan(
      operations.indexOf('dev.session.launchHarness')
    )
    expect(handoff.terminalId).toBe('term-9')
  })

  test('a run that ended while being stopped still moves', async () => {
    const { calls, service } = host({ cancelRefusal: 'already_completed', laneOpen: false })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToTerminal(SESSION_ID, 'run-chat')
    expect(launchesOf(calls)[0]?.body.resumeFromHarnessRunId).toBe('run-chat')
  })

  test('falls back to a fresh conversation when the harness cannot reopen it', async () => {
    const { calls, service } = host({ launchRefusals: ['capability_unavailable'] })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    const handoff = await model.handoffToTerminal(SESSION_ID, 'run-chat')
    const launches = launchesOf(calls)
    expect(launches).toHaveLength(2)
    expect(launches[1]?.body).not.toHaveProperty('resumeFromHarnessRunId')
    expect(launches[1]?.body.attachTerminal).toBe(true)
    expect(handoff.terminalId).toBe('term-9')
  })

  test('never retries any other refusal', async () => {
    const { calls, service } = host({ launchRefusals: ['invalid_state'] })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToTerminal(SESSION_ID, 'run-chat')).rejects.toThrow(
      'refused: invalid_state'
    )
    expect(launchesOf(calls)).toHaveLength(1)
  })

  test('gives up with a readable error when the run does not end, and launches nothing', async () => {
    const { calls, service } = host({ cancelIgnored: true, cancelKeepsLane: true })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToTerminal(SESSION_ID, 'run-chat')).rejects.toThrow(
      'The chat run is still going, so the conversation stayed here. Stop it and try again.'
    )
    expect(launchesOf(calls)).toHaveLength(0)
  })

  test('refuses a run that already runs in a terminal', async () => {
    const { calls, service } = host({ terminalRun: true })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToTerminal(SESSION_ID, 'run-chat')).rejects.toThrow(
      'This session has no agent running in chat.'
    )
    expect(calls.map((call) => call.operation)).not.toContain('dev.session.cancelHarness')
  })

  test('a refused stop stands: nothing is closed or launched', async () => {
    const { calls, service } = host({ cancelRefusal: 'stale_generation' })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToTerminal(SESSION_ID, 'run-chat')).rejects.toThrow(
      'refused: stale_generation'
    )
    const operations = calls.map((call) => call.operation)
    expect(operations).not.toContain('dev.harness.acpClose')
    expect(operations).not.toContain('dev.session.launchHarness')
  })
})
