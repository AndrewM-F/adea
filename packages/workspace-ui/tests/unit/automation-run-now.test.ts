import { describe, expect, test } from 'bun:test'

import {
  AUTOMATION_RUN_DEADLINE_MS,
  AUTOMATION_RUN_POLL_MS,
  AUTOMATION_RUN_WAIT_LIMIT_MS,
  automationRunBlockedCopy,
  automationRunToast,
  runAutomationNow,
} from '../../src/automation-run-now'
import type { Automation, AutomationRun } from '../../src/platform'

const brief = {
  automationId: 'uwf_brief',
  version: 1,
  spec: {
    name: 'Morning brief',
    inputs: [],
    steps: [{ id: 'brief', title: 'Write the morning brief', kind: 'agent', prompt: 'x' }],
  },
} as unknown as Automation
const checkOnly = {
  ...brief,
  automationId: 'uwf_check',
  spec: { ...brief.spec, name: 'Check', steps: [{ id: 'c', title: 'Check', kind: 'check' }] },
} as unknown as Automation

const run = (patch: Partial<AutomationRun> = {}): AutomationRun =>
  ({
    runId: 'uwr_1',
    automationId: brief.automationId,
    version: 1,
    trigger: 'manual',
    state: 'running',
    createdAt: '2026-12-21T08:00:00.000Z',
    updatedAt: '2026-12-21T08:00:00.000Z',
    ...patch,
  }) as AutomationRun

const approval = (state: 'waiting' | 'succeeded') => ({
  stepId: 'ok',
  kind: 'approval' as const,
  state,
  attempts: 0,
})

function service(options: { enabled?: boolean; runs?: () => AutomationRun } = {}) {
  const calls: string[] = []
  return {
    calls,
    service: {
      stepWorker: async () => {
        calls.push('worker')
        return { enabled: options.enabled ?? true, worktreeId: 'wt' }
      },
      run: async () => {
        calls.push('run')
        return run({ state: 'queued' })
      },
      runs: async () => {
        calls.push('runs')
        return [options.runs?.() ?? run({ state: 'succeeded' })]
      },
      cancel: async () => {
        calls.push('cancel')
        return run({ state: 'cancelled' })
      },
    },
  }
}

describe('Run now on an automation with agent steps (Dec 21 walk: Morning brief hung)', () => {
  test('with no step worker nothing starts, and the toast says how to turn agent steps on', async () => {
    const s = service({ enabled: false })
    let asked = 0
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => {
        asked += 1
        return true
      },
    })
    expect(s.calls).toEqual(['worker'])
    expect(asked).toBe(0)
    expect(automationRunToast('Morning brief', outcome)).toEqual({
      tone: 'error',
      title:
        'Nothing ran. Agent steps need a checkout on this computer. Pick one in Settings › Machines › Octy › Automations.',
    })
  })

  test('asks who pays first; Not now starts nothing', async () => {
    const s = service()
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => false,
    })
    expect(outcome).toEqual({ kind: 'declined' })
    expect(s.calls).toEqual(['worker'])
    expect(automationRunToast('Morning brief', outcome)).toBeUndefined()
  })

  test('confirmed, it starts and is followed to its end with a toast', async () => {
    const s = service()
    const started: AutomationRun[] = []
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => true,
      started: (value) => started.push(value),
      sleep: async () => {},
    })
    expect(s.calls).toEqual(['worker', 'run', 'runs'])
    expect(started).toHaveLength(1)
    expect(automationRunToast('Morning brief', outcome)).toEqual({
      tone: 'success',
      title: 'Morning brief finished.',
    })
  })

  test('an agent step still waiting for a worker is stopped, never left Running', async () => {
    let clock = Date.parse('2026-12-21T08:00:00.000Z')
    const waiting = run({
      steps: [
        {
          stepId: 'brief',
          kind: 'agent',
          state: 'waiting',
          attempts: 0,
          waitingSince: '2026-12-21T08:00:00.000Z',
        },
      ],
    })
    const s = service({ runs: () => waiting })
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => true,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(outcome.kind).toBe('stuck')
    expect(s.calls.at(-1)).toBe('cancel')
    expect(clock - Date.parse('2026-12-21T08:00:00.000Z')).toBeLessThanOrEqual(
      AUTOMATION_RUN_WAIT_LIMIT_MS + AUTOMATION_RUN_POLL_MS
    )
    expect(automationRunToast('Morning brief', outcome)).toEqual({
      tone: 'error',
      title: 'Morning brief didn’t finish, so it was stopped. Nothing was posted.',
    })
  })

  test('a run that outlives the deadline is stopped too', async () => {
    let clock = 0
    const s = service({ runs: () => run({ state: 'running' }) })
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => true,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(outcome.kind).toBe('stuck')
    expect(clock).toBeGreaterThanOrEqual(AUTOMATION_RUN_DEADLINE_MS)
  })

  test('a run that waits for the person’s approval is not stopped while it waits', async () => {
    let clock = 0
    const decidedAt = 3 * AUTOMATION_RUN_DEADLINE_MS
    const s = service({
      runs: () =>
        clock < decidedAt
          ? run({ steps: [approval('waiting')] })
          : clock < decidedAt + AUTOMATION_RUN_DEADLINE_MS / 2
            ? run({ steps: [approval('succeeded')] })
            : run({ state: 'succeeded', steps: [approval('succeeded')] }),
    })
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: brief,
      inputs: {},
      confirmPayer: async () => true,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    expect(s.calls).not.toContain('cancel')
    expect(outcome.kind).toBe('ended')
  })

  test('a failed run fails with a toast', () => {
    expect(
      automationRunToast('Morning brief', { kind: 'ended', run: run({ state: 'failed' }) })
    ).toEqual({ tone: 'error', title: 'Morning brief failed. The run failed. Nothing was posted.' })
    expect(
      automationRunToast('Nightly', {
        kind: 'ended',
        run: run({
          state: 'failed',
          failure: { stepId: 'a', code: 'STEP_FAILED' },
          steps: [
            {
              stepId: 'a',
              kind: 'agent',
              state: 'failed',
              attempts: 1,
              failureCode: 'STEP_AGENT_CANCELLED',
            },
          ],
        }),
      })?.title
    ).toBe('Nightly failed. The agent was stopped. Nothing was posted.')
  })

  test('an automation with no agent step needs no worker and no payer', async () => {
    expect(automationRunBlockedCopy(checkOnly, { enabled: false })).toBeUndefined()
    const s = service({ enabled: false })
    const outcome = await runAutomationNow({
      service: s.service,
      workspaceId: 'w',
      automation: checkOnly,
      inputs: {},
      confirmPayer: async () => false,
      sleep: async () => {},
    })
    expect(outcome.kind).toBe('ended')
    expect(s.calls).toEqual(['run', 'runs'])
  })

  test('the brief with no connected app starts nothing: no run, no payer, no agent (adea#446)', async () => {
    const builtIn = { ...brief, builtInKind: 'morning-brief' } as Automation
    for (const enabled of [true, false]) {
      const s = service({ enabled })
      const outcome = await runAutomationNow({
        service: s.service,
        workspaceId: 'w',
        automation: builtIn,
        inputs: {},
        confirmPayer: async () => {
          throw new Error('nobody pays for a run that does not start')
        },
      })
      expect(s.calls).toEqual(['worker'])
      expect(automationRunToast('Morning brief', outcome)).toEqual({
        tone: 'error',
        title: 'Nothing ran. No apps are connected for the brief to read.',
      })
    }
    expect(automationRunBlockedCopy(builtIn, { enabled: true, briefSources: 0 })).toBeDefined()
    expect(automationRunBlockedCopy(builtIn, { enabled: true, briefSources: 1 })).toBeUndefined()
  })

  test('check-ins skip the payer only where the shell says built-ins start no agent', async () => {
    const checkIns = { ...brief, builtInKind: 'check-ins' } as Automation
    for (const [contained, asked] of [
      [true, 0],
      [undefined, 1],
    ] as const) {
      const s = service()
      let count = 0
      await runAutomationNow({
        service: {
          ...s.service,
          stepWorker: async () => ({
            enabled: true,
            worktreeId: 'wt',
            ...(contained ? { builtInsContained: true } : {}),
          }),
        },
        workspaceId: 'w',
        automation: checkIns,
        inputs: {},
        confirmPayer: async () => {
          count += 1
          return true
        },
        sleep: async () => {},
      })
      expect(count).toBe(asked)
    }
  })
})
