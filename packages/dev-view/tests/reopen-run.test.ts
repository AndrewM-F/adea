// Starting an ended run's agent again (adea#450): "Resume" in the Agents panel did nothing, and
// `dev.session.resumeHarness` only records a generation. The agent really reopens through a launch
// into a new terminal that names the ended run.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, HarnessRun, Scope } from '@adea-ai/types/dev-runtime'
import { reopenRun } from '../src/agents/reopen-run'

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const ended = (overrides: Partial<HarnessRun> = {}): HarnessRun => ({
  id: 'run-1',
  scope: SCOPE,
  runtimeSessionId: 'session-1',
  installationId: 'inst-1',
  agentProfile: { id: 'profile-1', version: 2, displayName: 'Agent', capabilityPolicyVersion: 1 },
  modelId: 'model-1',
  terminalId: 'term-1',
  terminalGeneration: 1,
  nativeConversationId: 'c-1',
  state: 'completed',
  generation: 1,
  version: 1,
  ...overrides,
})

function host(refusals: string[] = []) {
  const commands: DevCommand[] = []
  const runtime = {
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const base = { schemaVersion: 1, operation: command.operation, requestId: command.requestId }
      const ok = (value: unknown) => ({ ...base, ok: true, value }) as unknown as DevReply
      if (command.operation === 'dev.session.list')
        return ok({ items: [{ id: 'session-1', generation: 7 }] })
      if (command.operation === 'dev.harness.acpConnections')
        return ok({
          items: [
            { id: 'acp-1', harnessInstallationId: 'inst-1', generation: 3 },
            { id: 'acp-2', harnessInstallationId: 'other', generation: 1 },
          ],
        })
      const code = command.operation === 'dev.session.launchHarness' ? refusals.shift() : undefined
      if (code)
        return {
          ...base,
          ok: false,
          error: { code, retryable: false, message: `refused: ${code}` },
        } as unknown as DevReply
      return ok({ id: 'run-2', terminalId: 'term-2' })
    },
  }
  const bodies = (operation: string) =>
    commands
      .filter((command) => command.operation === operation)
      .map((command) => command.body as Record<string, unknown>)
  return { runtime, commands, bodies }
}

describe('reopenRun', () => {
  test('launches the same harness into a terminal, reopening the ended run', async () => {
    const { runtime, commands, bodies } = host()
    expect(await reopenRun(runtime, SCOPE, ended())).toEqual({
      ok: true,
      value: { terminalId: 'term-2' },
    })
    expect(bodies('dev.session.launchHarness')).toEqual([
      {
        runtimeSessionId: 'session-1',
        expectedGeneration: 7,
        harnessInstallationId: 'inst-1',
        agentProfileId: 'profile-1',
        agentProfileVersion: 2,
        modelId: 'model-1',
        attachTerminal: true,
        resumeFromHarnessRunId: 'run-1',
      },
    ])
    // A terminal run holds no structured connection: another agent's is left alone.
    expect(commands.map((command) => command.operation)).not.toContain('dev.harness.acpClose')
  })

  test('closes only the connection an ended chat run left open', async () => {
    const { runtime, bodies } = host()
    await reopenRun(runtime, SCOPE, ended({ terminalId: undefined }))
    expect(bodies('dev.harness.acpClose')).toEqual([
      { acpConnectionId: 'acp-1', expectedGeneration: 3 },
    ])
  })

  test('starts a new conversation only when asked to, and only for a conversation that is gone', async () => {
    const strict = host(['capability_unavailable'])
    expect(await reopenRun(strict.runtime, SCOPE, ended())).toMatchObject({
      ok: false,
      message: 'refused: capability_unavailable',
    })
    const gone = host(['capability_unavailable'])
    const options = { freshFallback: true, alongside: true }
    expect((await reopenRun(gone.runtime, SCOPE, ended(), options)).ok).toBe(true)
    const launches = gone.bodies('dev.session.launchHarness')
    expect(launches).toHaveLength(2)
    expect(launches[1]).not.toHaveProperty('resumeFromHarnessRunId')
    expect(launches[1]?.alongside).toBe(true)
    const busy = host(['invalid_state'])
    expect((await reopenRun(busy.runtime, SCOPE, ended(), options)).ok).toBe(false)
    expect(busy.bodies('dev.session.launchHarness')).toHaveLength(1)
  })
})
