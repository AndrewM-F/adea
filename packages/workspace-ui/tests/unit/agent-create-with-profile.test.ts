// A new Agent with a named profile takes two calls. When only the second fails the Agent exists, so
// the create must not read as failed: another press of Create agent would make a second one.
import { afterEach, expect, test } from 'bun:test'
import type { AgentSummary } from '@adea-ai/types'

const { clearRecordedToasts, recordedTitles } = await import('./toast-recorder')
const { createAgentWithModelProfile } = await import('../../src/agent-model-profiles-service')

afterEach(() => clearRecordedToasts())

const input = { name: 'Ada', profileId: 'prf_1', profileVersion: 'pfv_1' }

function harness(pick: () => Promise<unknown>) {
  const calls: unknown[] = []
  return {
    calls,
    deps: {
      client: {
        setAgentModelProfile: async (...args: unknown[]) => {
          calls.push(args)
          return (await pick()) as never
        },
      },
      workspaceId: 'ws_1',
      create: async (made: unknown) => {
        calls.push(made)
        return { id: 'agent-1', name: 'Ada' } as AgentSummary
      },
      refresh: async () => void calls.push('refresh'),
    },
  }
}

test('sets the picked profile on the Agent it made', async () => {
  const { calls, deps } = harness(async () => undefined)
  await createAgentWithModelProfile(deps, { ...input, modelProfileId: 'mp_1' })
  expect(calls).toEqual([input, ['ws_1', 'agent-1', 'mp_1'], 'refresh'])
  expect(recordedTitles()).toEqual([])
})

test('a profile that could not be set leaves a created Agent, and says so', async () => {
  const { calls, deps } = harness(async () => {
    throw new Error('503')
  })
  await createAgentWithModelProfile(deps, { ...input, modelProfileId: 'mp_1' })
  expect(calls).toEqual([input, ['ws_1', 'agent-1', 'mp_1'], 'refresh'])
  expect(recordedTitles()).toEqual(['Ada was created without its profile. Choose it in Customize.'])
})

const create = async () => {
  throw new Error('offline')
}

test('a create that fails still fails', async () => {
  const { deps } = harness(async () => undefined)
  await expect(createAgentWithModelProfile({ ...deps, create }, input)).rejects.toThrow('offline')
})
