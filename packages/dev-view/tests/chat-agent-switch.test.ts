// Switch agent/model and Fork from turn (adea#399): the plan picks native resume only where the
// same harness can reopen its own conversation, and a reviewed portable handoff otherwise; the
// execution refuses a stale review or an unconfirmed stop, never mutates the original session,
// makes a new worktree only when asked, journals the transition, and a retry never dispatches twice.
import { describe, expect, test } from 'bun:test'
import type { DevCommand, HarnessRun } from '@adea-ai/types/dev-runtime'

import {
  executeAgentSwitch,
  planAgentSwitch,
  type AgentChoices,
  type AgentSwitchDeps,
  type AgentSwitchRequest,
} from '../src/chat/model/agent-switch'
import { ChatRuntimeError } from '../src/chat/model/commands'
import { createSessionLineageStore } from '../src/chat/model/session-lineage'
import type { ChatTurn } from '../src/chat/model/turns'
import type { ChatConversation, ConversationCreateInput } from '../src/chat/model/types'
import type { DevRuntimeService } from '../src/platform'

const scope = { accountId: 'account-a', workspaceId: 'workspace-a', runtimeNodeId: 'node-a' }
const choices: AgentChoices = {
  agentProfile: { id: 'profile-1', version: 3 },
  harnesses: [
    {
      installationId: 'claude-1',
      family: 'claude',
      name: 'Claude Code',
      acp: false,
      models: [
        { id: 'sonnet', displayName: 'Sonnet' },
        { id: 'opus', displayName: 'Opus' },
      ],
    },
    {
      installationId: 'codex-1',
      family: 'codex',
      name: 'Codex',
      acp: true,
      models: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }],
    },
  ],
}

const conversation = (generation = 2): ChatConversation => ({
  runtimeSessionId: 'session-a',
  scope,
  projectId: 'project-a',
  repoId: 'repo-a',
  worktreeId: 'worktree-a',
  title: 'Cache work',
  status: 'ready',
  archived: false,
  projection: 'structured',
  generation,
  version: generation,
  draft: '',
  draftBlocks: [],
  events: [],
  retention: { maxEvents: 1000, complete: true },
})

const run = (overrides: Partial<HarnessRun> = {}): HarnessRun =>
  ({
    id: 'run-a',
    scope,
    runtimeSessionId: 'session-a',
    installationId: 'claude-1',
    agentProfile: { id: 'profile-1', version: 3 },
    modelId: 'sonnet',
    nativeConversationId: 'native-1',
    state: 'completed',
    generation: 2,
    startedAt: '2026-12-15T10:00:00Z',
    version: 1,
    ...overrides,
  }) as HarnessRun

const turns: readonly ChatTurn[] = [
  {
    id: 'prompt-1',
    user: {
      id: 'prompt-1',
      role: 'user',
      kind: 'turn.user_input',
      label: 'You',
      body: 'Keep the API frozen.',
    } as never,
    entries: [
      {
        type: 'text',
        id: 'a1',
        text: 'Frozen.',
        source: 'message',
        truncated: false,
        failed: false,
        eventIds: [],
      },
    ],
  },
  {
    id: 'prompt-2',
    user: {
      id: 'prompt-2',
      role: 'user',
      kind: 'turn.user_input',
      label: 'You',
      body: 'Now refactor.',
    } as never,
    entries: [
      {
        type: 'text',
        id: 'a2',
        text: 'Refactored.',
        source: 'message',
        truncated: false,
        failed: false,
        eventIds: [],
      },
    ],
  },
]

const request = (overrides: Partial<AgentSwitchRequest> = {}): AgentSwitchRequest => ({
  mode: 'switch',
  source: conversation(),
  sourceRun: run(),
  target: { installationId: 'codex-1', modelId: 'gpt-5-codex' },
  worktree: 'same',
  newPrompt: 'Continue with the benchmarks.',
  turns,
  historyComplete: true,
  ...overrides,
})

const reply = (value: unknown) => ({ ok: true, value }) as never

function harness(
  options: { runs?: HarnessRun[]; generation?: number; createFails?: boolean } = {}
) {
  const calls: string[] = []
  const created: ConversationCreateInput[] = []
  const commands: DevCommand[] = []
  let runs = options.runs ?? [run()]
  let createFails = options.createFails ?? false
  const runtime = {
    execute: async (command: DevCommand) => {
      commands.push(command)
      switch (command.operation) {
        case 'dev.worktree.list':
          return reply({
            items: [
              { id: 'worktree-a', generation: 4, headSha: 'stale-sha', projectId: 'project-a' },
            ],
          })
        case 'dev.git.status':
          return reply({
            worktreeId: 'worktree-a',
            headSha: 'abc123def456',
            entries: [],
            indexSha: 'i',
            observedAt: 'now',
          })
        case 'dev.worktree.create':
          return reply({ worktree: { id: 'worktree-new' } })
        case 'dev.terminal.terminate':
          calls.push(`terminate:${String(command.body.terminalId)}`)
          // The host observes the terminal's exit and settles the run bound to it.
          runs = runs.map((item) =>
            item.terminalId === command.body.terminalId
              ? { ...item, state: 'disconnected' as const }
              : item
          )
          return reply({})
        default:
          throw new Error(`unexpected ${command.operation}`)
      }
    },
  } as unknown as DevRuntimeService
  // A Map stands in for localStorage.
  const storage = new Map<string, string>()
  const deps: AgentSwitchDeps = {
    runtime,
    journal: createSessionLineageStore({
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    }),
    choices,
    stopTimeoutMs: 200,
    stopIntervalMs: 1,
    now: () => new Date('2026-12-15T12:00:00Z'),
    model: {
      attach: async (id) => {
        calls.push(`attach:${id}`)
        return id === 'session-a'
          ? conversation(options.generation ?? 2)
          : { ...conversation(), runtimeSessionId: id }
      },
      runs: async () => runs,
      cancel: async (_id, runId) => {
        calls.push(`cancel:${runId}`)
        runs = runs.map((item) =>
          item.id === runId ? { ...item, state: 'cancelled' as const } : item
        )
        return conversation()
      },
      relaunch: async (id, input, from) => {
        calls.push(`relaunch:${id}:${input.modelId}:${from}`)
        return conversation()
      },
      create: async (input) => {
        if (createFails) {
          createFails = false
          throw new ChatRuntimeError({
            code: 'unavailable',
            retryable: true,
            message: 'Runtime restarting.',
          })
        }
        created.push(input)
        calls.push(`create:${input.worktreeId}`)
        return { ...conversation(), runtimeSessionId: 'session-new', worktreeId: input.worktreeId }
      },
    },
  }
  return { deps, calls, created, commands }
}

describe('planAgentSwitch', () => {
  test('same harness with a native conversation reopens it with the new model', () => {
    const plan = planAgentSwitch(
      request({ target: { installationId: 'claude-1', modelId: 'opus' } }),
      choices
    )
    expect(plan).toMatchObject({
      kind: 'native_resume',
      fromHarnessRunId: 'run-a',
      needsStop: false,
    })
  })

  test('another harness gets a portable handoff with its reason', () => {
    const plan = planAgentSwitch(request(), choices)
    if (plan.kind !== 'portable_handoff') throw new Error(plan.kind)
    expect(plan.whyPortable).toContain('Another agent cannot reopen')
    expect(plan.handoff.prompt).toContain('Keep the API frozen.')
    expect(plan.target.acp).toBe(true)
  })

  test('a harness that recorded no conversation falls back to a handoff', () => {
    const plan = planAgentSwitch(
      request({
        sourceRun: run({ nativeConversationId: undefined }),
        target: { installationId: 'claude-1', modelId: 'opus' },
      }),
      choices
    )
    expect(plan.kind).toBe('portable_handoff')
  })

  test('a working agent must be stopped before another writes its checkout', () => {
    const live = run({ state: 'working' })
    expect(planAgentSwitch(request({ sourceRun: live }), choices)).toMatchObject({
      needsStop: true,
    })
    expect(planAgentSwitch(request({ sourceRun: live, worktree: 'new' }), choices)).toMatchObject({
      needsStop: false,
    })
  })

  test('an idle agent is stopped without asking; a working one asks first', () => {
    // adea#399 device run: the switch demanded the "Stop the agent" tick for a Pi waiting at its
    // prompt.
    expect(
      planAgentSwitch(request({ sourceRun: run({ state: 'awaiting_input' }) }), choices)
    ).toMatchObject({ needsStop: true, stopNeedsConfirmation: false })
    expect(
      planAgentSwitch(request({ sourceRun: run({ state: 'working' }) }), choices)
    ).toMatchObject({ needsStop: true, stopNeedsConfirmation: true })
  })

  test('refuses an agent not installed here, a model it does not offer, and no change', () => {
    expect(
      planAgentSwitch(request({ target: { installationId: 'elsewhere' } }), choices)
    ).toMatchObject({
      kind: 'refused',
      reason: 'unsupported_target',
    })
    expect(
      planAgentSwitch(request({ target: { installationId: 'codex-1', modelId: 'nope' } }), choices)
    ).toMatchObject({ kind: 'refused', reason: 'unsupported_model' })
    expect(
      planAgentSwitch(
        request({ target: { installationId: 'claude-1', modelId: 'sonnet' } }),
        choices
      )
    ).toMatchObject({ kind: 'refused', reason: 'no_change' })
    expect(
      planAgentSwitch(request({ source: { ...conversation(), archived: true } }), choices)
    ).toMatchObject({ kind: 'refused', reason: 'archived' })
  })

  test('a fork is always a handoff, even to the same harness and model', () => {
    const plan = planAgentSwitch(
      request({
        mode: 'fork',
        forkTurnId: 'prompt-1',
        worktree: 'new',
        target: { installationId: 'claude-1', modelId: 'sonnet' },
      }),
      choices
    )
    if (plan.kind !== 'portable_handoff') throw new Error(plan.kind)
    expect(plan.handoff.prompt).not.toContain('Now refactor.')
  })
})

describe('executeAgentSwitch', () => {
  test('native resume relaunches the same session; nothing new is created', async () => {
    const { deps, calls, created } = harness()
    const req = request({ target: { installationId: 'claude-1', modelId: 'opus' } })
    const result = await executeAgentSwitch(deps, req, planAgentSwitch(req, choices), {
      key: 'k-native',
      confirmStop: false,
    })
    expect(calls).toContain('relaunch:session-a:opus:run-a')
    expect(created).toHaveLength(0)
    expect(result.transition).toMatchObject({ state: 'completed', continuity: 'native_resume' })
  })

  test('a portable switch stops a confirmed working agent, then starts a new session in the same worktree', async () => {
    const live = run({ state: 'working' })
    const { deps, calls, created } = harness({ runs: [live] })
    const req = request({ sourceRun: live })
    const plan = planAgentSwitch(req, choices)
    await expect(
      executeAgentSwitch(deps, req, plan, { key: 'k1', confirmStop: false })
    ).rejects.toThrow('Confirm stopping it first')
    expect(calls.some((call) => call.startsWith('cancel'))).toBe(false)
    const result = await executeAgentSwitch(deps, req, plan, { key: 'k1', confirmStop: true })
    expect(calls).toContain('cancel:run-a')
    expect(created[0]).toMatchObject({
      worktreeId: 'worktree-a',
      harnessInstallationId: 'codex-1',
      modelId: 'gpt-5-codex',
      attachTerminal: false,
      agentProfileId: 'profile-1',
      agentProfileVersion: 3,
      idempotencyKey: 'k1:session',
    })
    expect(created[0]!.initialPrompt).toContain('## New request\nContinue with the benchmarks.')
    expect(result.transition).toMatchObject({
      state: 'completed',
      continuity: 'portable_handoff',
      sourceSessionId: 'session-a',
      targetSessionId: 'session-new',
    })
    expect(deps.journal.originOf(scope, 'session-new')?.key).toBe('k1')
  })

  test('stopping the source hands the source chat its new generation before the new session starts', async () => {
    // adea#399 device run: the source chat read "This transcript belongs to an older runtime
    // generation." after a switch, because stopping its agent moved the session on.
    const live = run({ state: 'working' })
    const { deps, calls } = harness({ runs: [live] })
    let stopped = false
    const attach = deps.model.attach
    const seen: Array<{ generation: number; createdYet: boolean }> = []
    const result = await executeAgentSwitch(
      {
        ...deps,
        model: {
          ...deps.model,
          attach: async (id) => {
            const attached = await attach(id)
            return id === 'session-a' && stopped ? { ...attached, generation: 3 } : attached
          },
          cancel: async (id, runId) => {
            stopped = true
            return deps.model.cancel(id, runId)
          },
        },
        onSourceStopped: (stoppedSource) =>
          seen.push({
            generation: stoppedSource.generation,
            createdYet: calls.some((call) => call.startsWith('create')),
          }),
      },
      request({ sourceRun: live }),
      planAgentSwitch(request({ sourceRun: live }), choices),
      { key: 'moving', confirmStop: true }
    )
    expect(seen).toEqual([{ generation: 3, createdYet: false }])
    expect(result.conversation.runtimeSessionId).toBe('session-new')
  })

  test('an agent in a terminal is stopped by ending its terminal, without a confirmation when idle', async () => {
    // adea#399 device run: after a Pi to Claude switch Pi kept running (cancelling a terminal run
    // only marked it) and the Pi chat went empty, because the cancel moved its session to a new
    // generation. Ending the terminal ends Pi and settles its run in the same generation.
    const idle = run({
      state: 'awaiting_input',
      installationId: 'claude-1',
      terminalId: 'term-1',
      terminalGeneration: 1,
    })
    const { deps, calls, created } = harness({ runs: [idle] })
    const req = request({ sourceRun: idle })
    const plan = planAgentSwitch(req, choices)
    const result = await executeAgentSwitch(deps, req, plan, { key: 'idle', confirmStop: false })
    expect(calls).toContain('terminate:term-1')
    expect(calls.some((call) => call.startsWith('cancel'))).toBe(false)
    expect(calls.indexOf('terminate:term-1')).toBeLessThan(
      calls.findIndex((call) => call.startsWith('create'))
    )
    expect(created).toHaveLength(1)
    expect(result.conversation.runtimeSessionId).toBe('session-new')
  })

  test('a fork into a new worktree starts it at the source checkout’s exact commit', async () => {
    const { deps, created, commands } = harness()
    const req = request({ mode: 'fork', forkTurnId: 'prompt-1', worktree: 'new' })
    await executeAgentSwitch(deps, req, planAgentSwitch(req, choices), {
      key: 'fork-key',
      confirmStop: false,
    })
    const create = commands.find((command) => command.operation === 'dev.worktree.create')!
    expect(create.body).toMatchObject({ baseRef: 'abc123def456', branchName: 'adea/fork-forkkey' })
    expect(create.idempotencyKey).toBe('fork-key:worktree')
    expect(created[0]!.worktreeId).toBe('worktree-new')
  })

  test('a stale review dispatches nothing', async () => {
    const { deps, created, calls } = harness({ generation: 3 })
    const req = request()
    await expect(
      executeAgentSwitch(deps, req, planAgentSwitch(req, choices), { key: 'k', confirmStop: true })
    ).rejects.toMatchObject({ code: 'stale_generation' })
    const newer = harness({
      runs: [run(), run({ id: 'run-b', startedAt: '2026-12-15T11:00:00Z' })],
    })
    await expect(
      executeAgentSwitch(newer.deps, req, planAgentSwitch(req, choices), {
        key: 'k',
        confirmStop: true,
      })
    ).rejects.toMatchObject({ code: 'stale_generation' })
    expect(created).toHaveLength(0)
    expect(calls.some((call) => call.startsWith('cancel'))).toBe(false)
  })

  test('a failed launch is journaled, and the retry reuses the worktree and does not dispatch twice', async () => {
    const { deps, created, commands } = harness({ createFails: true })
    const req = request({ worktree: 'new' })
    const plan = planAgentSwitch(req, choices)
    await expect(
      executeAgentSwitch(deps, req, plan, { key: 'retry', confirmStop: false })
    ).rejects.toThrow('Runtime restarting.')
    expect(deps.journal.transition('retry')).toMatchObject({
      state: 'failed',
      createdWorktreeId: 'worktree-new',
    })
    await executeAgentSwitch(deps, req, plan, { key: 'retry', confirmStop: false })
    expect(commands.filter((command) => command.operation === 'dev.worktree.create')).toHaveLength(
      1
    )
    expect(created).toHaveLength(1)
    // A third call with the same key finds the completed transition and dispatches nothing.
    await executeAgentSwitch(deps, req, plan, { key: 'retry', confirmStop: false })
    expect(created).toHaveLength(1)
  })
})
