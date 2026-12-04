// Moving a harness conversation between its CLI and chat: a restart reopens the ended run's
// conversation (`resumeFromHarnessRunId`) and starts a fresh one only when the host says it cannot
// be reopened; Continue in chat stops the terminal run, ends its terminal, waits for the host to
// see both gone, and reopens the conversation on the structured lane.
import { describe, expect, test } from 'bun:test'

import type {
  DevErrorCode,
  DevReply,
  HarnessRun,
  RuntimeSession,
  Scope,
  TerminalRecord,
} from '@adea-ai/types/dev-runtime'
import type { DevRuntimeService } from '../src/platform'
import { createChatConversationModel } from '../src/chat/model'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const SESSION_ID = '00000000-0000-4000-8000-000000000010'
const profile = { agentProfileId: 'profile-1', agentProfileVersion: 1 }

type Call = { operation: string; body: Record<string, unknown>; idempotencyKey?: string }

function reply(operation: string, value: unknown): DevReply {
  return {
    schemaVersion: 1,
    operation,
    requestId: 'request-1',
    ok: true,
    value,
    observedAt: '2026-12-01T00:00:00.000Z',
  } as DevReply
}

function refusal(operation: string, code: DevErrorCode, message = code): DevReply {
  return {
    schemaVersion: 1,
    operation,
    requestId: 'request-1',
    ok: false,
    error: { code, retryable: false, message },
    observedAt: '2026-12-01T00:00:00.000Z',
  } as DevReply
}

/**
 * A host with one session whose run `run-cli` holds a conversation in terminal `term-1`.
 * `launchRefusals` answers the next launches, in order, before any launch succeeds.
 */
function host(
  options: {
    runState?: HarnessRun['state']
    terminalState?: TerminalRecord['state']
    /** Ends the terminal when it is terminated; false keeps it running (a CLI that ignores it). */
    terminateEnds?: boolean
    launchRefusals?: DevErrorCode[]
    cancelRefusal?: DevErrorCode
    noTerminal?: boolean
  } = {}
) {
  const calls: Call[] = []
  let generation = 1
  let runState: HarnessRun['state'] = options.runState ?? 'working'
  let terminalState: TerminalRecord['state'] = options.terminalState ?? 'running'
  const refusals = [...(options.launchRefusals ?? [])]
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
    ...(runState === 'working' ? { activeHarnessRunId: 'run-cli' } : {}),
  })
  const run = (): HarnessRun =>
    ({
      id: 'run-cli',
      scope: SCOPE,
      runtimeSessionId: SESSION_ID,
      installationId: 'inst-claude',
      agentProfile: {
        id: 'profile-1',
        version: 1,
        displayName: 'Agent',
        capabilityPolicyVersion: 1,
      },
      modelId: 'claude-sonnet',
      effort: 'high',
      ...(options.noTerminal ? {} : { terminalId: 'term-1', terminalGeneration: 3 }),
      nativeConversationId: '11111111-1111-4111-8111-111111111111',
      state: runState,
      generation: 1,
      version: 1,
    }) as HarnessRun
  const terminal = (): TerminalRecord =>
    ({
      id: 'term-1',
      scope: SCOPE,
      runtimeSessionId: SESSION_ID,
      worktreeId: 'worktree-1',
      sidecarId: 'sidecar-1',
      processRecordId: 'process-1',
      state: terminalState,
      health: 'healthy',
      lastSeq: '1',
      generation: 3,
    }) as TerminalRecord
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
          return reply(operation, { items: [run()] })
        case 'dev.terminal.list':
          return reply(operation, { items: [terminal()] })
        case 'dev.session.cancelHarness':
          if (options.cancelRefusal) {
            // Already over: the CLI exited on its own while the stop was on its way.
            if (options.cancelRefusal === 'already_completed') runState = 'completed'
            return refusal(operation, options.cancelRefusal)
          }
          // The host's stop: the run disconnects and the session moves to a new generation.
          runState = 'disconnected'
          generation += 1
          return reply(operation, run())
        case 'dev.terminal.terminate':
          if (options.terminateEnds !== false) terminalState = 'exited'
          return reply(operation, terminal())
        case 'dev.session.launchHarness': {
          const refused = refusals.shift()
          if (refused) return refusal(operation, refused, `refused: ${refused}`)
          return reply(operation, { id: 'run-chat', runtimeSessionId: SESSION_ID })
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

describe('relaunch', () => {
  const input = {
    ...profile,
    harnessInstallationId: 'inst-claude',
    harnessDefaultModel: true as const,
  }

  test('reopens the ended run’s conversation', async () => {
    const { calls, service } = host({ runState: 'completed' })
    const model = createChatConversationModel(service, SCOPE)
    await model.relaunch(SESSION_ID, { ...input, initialPrompt: 'Go on' }, 'run-cli')
    const launches = launchesOf(calls)
    expect(launches).toHaveLength(1)
    expect(launches[0]?.body).toMatchObject({
      harnessInstallationId: 'inst-claude',
      resumeFromHarnessRunId: 'run-cli',
      initialPrompt: 'Go on',
    })
  })

  for (const code of ['capability_unavailable', 'not_found'] as const)
    test(`starts a fresh conversation once when the host answers ${code}`, async () => {
      const { calls, service } = host({ runState: 'completed', launchRefusals: [code] })
      const model = createChatConversationModel(service, SCOPE)
      await model.relaunch(SESSION_ID, { ...input, idempotencyKey: 'k-1' }, 'run-cli')
      const launches = launchesOf(calls)
      expect(launches).toHaveLength(2)
      expect(launches[0]?.body.resumeFromHarnessRunId).toBe('run-cli')
      expect(launches[0]?.idempotencyKey).toBe('k-1')
      expect(launches[1]?.body).not.toHaveProperty('resumeFromHarnessRunId')
      // The fresh launch is another request, not a replay of the refused one.
      expect(launches[1]?.idempotencyKey).not.toBe('k-1')
    })

  test('never retries any other refusal', async () => {
    const { calls, service } = host({ runState: 'completed', launchRefusals: ['invalid_state'] })
    const model = createChatConversationModel(service, SCOPE)
    await expect(model.relaunch(SESSION_ID, input, 'run-cli')).rejects.toThrow(
      'refused: invalid_state'
    )
    expect(launchesOf(calls)).toHaveLength(1)
  })

  test('a fresh launch that is refused too reports that refusal', async () => {
    const { calls, service } = host({
      runState: 'completed',
      launchRefusals: ['capability_unavailable', 'capability_unavailable'],
    })
    const model = createChatConversationModel(service, SCOPE)
    await expect(model.relaunch(SESSION_ID, input, 'run-cli')).rejects.toThrow(
      'refused: capability_unavailable'
    )
    expect(launchesOf(calls)).toHaveLength(2)
  })
})

describe('handoffToChat', () => {
  test('stops the terminal run, ends its terminal, then reopens the conversation in chat', async () => {
    const { calls, service } = host()
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToChat(SESSION_ID, 'run-cli')
    const order = calls
      .map((call) => call.operation)
      .filter((operation) =>
        [
          'dev.session.cancelHarness',
          'dev.terminal.terminate',
          'dev.session.launchHarness',
        ].includes(operation)
      )
    expect(order).toEqual([
      'dev.session.cancelHarness',
      'dev.terminal.terminate',
      'dev.session.launchHarness',
    ])
    expect(calls.find((call) => call.operation === 'dev.session.cancelHarness')?.body).toEqual({
      runtimeSessionId: SESSION_ID,
      expectedGeneration: 1,
      harnessRunId: 'run-cli',
    })
    expect(calls.find((call) => call.operation === 'dev.terminal.terminate')?.body).toMatchObject({
      terminalId: 'term-1',
      expectedGeneration: 3,
    })
    // The same harness, profile, model and level, on the structured lane, at the new generation.
    const launch = launchesOf(calls)[0]?.body
    expect(launch).toEqual({
      runtimeSessionId: SESSION_ID,
      expectedGeneration: 2,
      ...profile,
      harnessInstallationId: 'inst-claude',
      modelId: 'claude-sonnet',
      effort: 'high',
      resumeFromHarnessRunId: 'run-cli',
    })
  })

  test('uses the session’s active run when none is named', async () => {
    const { calls, service } = host()
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToChat(SESSION_ID)
    expect(launchesOf(calls)[0]?.body.resumeFromHarnessRunId).toBe('run-cli')
  })

  test('falls back to a fresh conversation when the harness cannot reopen it', async () => {
    const { calls, service } = host({ launchRefusals: ['capability_unavailable'] })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToChat(SESSION_ID, 'run-cli')
    const launches = launchesOf(calls)
    expect(launches).toHaveLength(2)
    expect(launches[1]?.body).not.toHaveProperty('resumeFromHarnessRunId')
  })

  test('a run that already ended is not stopped again, and an exited terminal is not ended', async () => {
    const { calls, service } = host({ runState: 'completed', terminalState: 'exited' })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToChat(SESSION_ID, 'run-cli')
    const operations = calls.map((call) => call.operation)
    expect(operations).not.toContain('dev.session.cancelHarness')
    expect(operations).not.toContain('dev.terminal.terminate')
    expect(launchesOf(calls)).toHaveLength(1)
  })

  test('a run that ended while being stopped still moves', async () => {
    const { calls, service } = host({ cancelRefusal: 'already_completed' })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await model.handoffToChat(SESSION_ID, 'run-cli')
    expect(calls.map((call) => call.operation)).toContain('dev.terminal.terminate')
    expect(launchesOf(calls)[0]?.body.resumeFromHarnessRunId).toBe('run-cli')
  })

  test('gives up with a readable error when the terminal does not end, and launches nothing', async () => {
    const { calls, service } = host({ terminateEnds: false })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToChat(SESSION_ID, 'run-cli')).rejects.toThrow(
      'The terminal is still running, so the conversation stayed there. Close it and try again.'
    )
    expect(launchesOf(calls)).toHaveLength(0)
  })

  test('refuses a run with no terminal', async () => {
    const { calls, service } = host({ noTerminal: true })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToChat(SESSION_ID, 'run-cli')).rejects.toThrow(
      'This session has no agent running in a terminal.'
    )
    expect(calls.map((call) => call.operation)).not.toContain('dev.session.cancelHarness')
  })

  test('a refused stop stands: nothing is ended or launched', async () => {
    const { calls, service } = host({ cancelRefusal: 'stale_generation' })
    const model = createChatConversationModel(service, SCOPE, fastWait)
    await expect(model.handoffToChat(SESSION_ID, 'run-cli')).rejects.toThrow('stale_generation')
    const operations = calls.map((call) => call.operation)
    expect(operations).not.toContain('dev.terminal.terminate')
    expect(operations).not.toContain('dev.session.launchHarness')
  })
})
