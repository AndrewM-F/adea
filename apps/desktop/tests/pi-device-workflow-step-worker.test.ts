// The step worker runs a workflow's agent steps as ordinary Dev sessions on this machine: only for
// the workspace whose host runs here, only once a checkout is chosen, one step at a time. It reports
// the outcome with the session as its output reference, never the agent's words.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply } from '../../../packages/types/src/dev-runtime'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'
import type { UserWorkflowStepReport } from '../shell/src/pi-device/local-workflows'
import { createWorkflowStepWorker } from '../shell/src/pi-device/workflow-step-worker'

const WORKSPACE = '0b5c1f7e-2d3a-4b6c-8d9e-0f1a2b3c4d5e'
const RUN = 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD'
const scope = { accountId: 'acct', workspaceId: WORKSPACE, runtimeNodeId: 'node' }
const T0 = Date.parse('2026-12-16T12:00:00.000Z')

const claim = (attempt = 1) => ({
  runId: RUN,
  workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
  stepId: 'build',
  title: 'Build it',
  prompt: 'Run the build and fix what fails.',
  inputs: {},
  attempt,
  leaseExpiresAt: new Date(T0 + 30 * 60_000).toISOString(),
})

function harness(
  options: {
    chosen?: string
    claims?: unknown[]
    states?: string[]
    refuse?: string
    scopeWorkspace?: string
  } = {}
) {
  let clock = T0
  const claims = [...(options.claims ?? [claim()])]
  const states = [...(options.states ?? ['starting', 'working', 'awaiting_input'])]
  const reports: UserWorkflowStepReport[] = []
  const commands: DevCommand[] = []
  const saved: unknown[] = []
  const host = {
    workspaceId: WORKSPACE,
    ready: () => true,
  } as unknown as PiDeviceLocalHost
  const reply = (command: DevCommand, value: unknown): DevReply => ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
    observedAt: new Date(clock).toISOString(),
  })
  const worker = createWorkflowStepWorker({
    host: () => host,
    settings: {
      load: () =>
        options.chosen ? { v: 1, workspaces: { [WORKSPACE]: { worktreeId: options.chosen } } } : {},
      save: (value) => saved.push(value),
    },
    lane: {
      claim: async () => claims.shift() as Record<string, unknown> | undefined,
      report: async (_workspaceId, report) => void reports.push(report),
    },
    dev: {
      scope: () => ({ ...scope, workspaceId: options.scopeWorkspace ?? WORKSPACE }),
      dispatch: async (command) => {
        commands.push(command)
        if (options.refuse === command.operation)
          return {
            schemaVersion: 1,
            operation: command.operation,
            requestId: command.requestId,
            ok: false,
            error: { code: 'unauthorized', retryable: false, message: 'no' },
          } as DevReply
        switch (command.operation) {
          case 'dev.worktree.list':
            return reply(command, {
              items: [
                {
                  id: 'wt_1',
                  projectId: 'prj_1',
                  repoId: 'repo_1',
                  canonicalRoot: '/somewhere/adea',
                },
                { id: 'wt_2', projectId: 'prj_1', repoId: 'repo_1', title: 'Release' },
              ],
            })
          case 'dev.session.create':
            return reply(command, { id: 'ses_1', generation: 3 })
          case 'dev.session.launchDefault':
            return reply(command, { id: 'run_1', state: 'starting' })
          case 'dev.harness.runs':
            return reply(command, { items: [{ id: 'run_1', state: states.shift() ?? 'working' }] })
          default:
            return reply(command, {})
        }
      },
    },
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  })
  return { worker, reports, commands, saved, advance: (ms: number) => void (clock += ms) }
}

describe('the workflow step worker', () => {
  test('idles until a checkout is chosen, and never claims for another workspace', async () => {
    const idle = harness()
    await idle.worker.tick()
    expect(idle.commands).toEqual([])
    expect(idle.reports).toEqual([])
    const elsewhere = harness({ chosen: 'wt_1', scopeWorkspace: 'another-workspace' })
    await elsewhere.worker.tick()
    expect(elsewhere.commands).toEqual([])
    expect(elsewhere.reports).toEqual([])
  })

  test('runs a claimed step as a Dev session in the checkout and reports when the turn ends', async () => {
    const { worker, reports, commands } = harness({ chosen: 'wt_1' })
    await worker.tick()
    const create = commands.find((command) => command.operation === 'dev.session.create')!
    expect(create.body).toEqual({ projectId: 'prj_1', repoId: 'repo_1', worktreeId: 'wt_1' })
    expect(create.scope).toEqual(scope)
    const launch = commands.find((command) => command.operation === 'dev.session.launchDefault')!
    expect(launch.body).toMatchObject({
      runtimeSessionId: 'ses_1',
      expectedGeneration: 3,
      initialPrompt: 'Run the build and fix what fails.',
      attachTerminal: true,
    })
    expect(launch.resource).toEqual({ kind: 'runtime_session', id: 'ses_1', generation: 3 })
    expect(launch.idempotencyKey).not.toBe(create.idempotencyKey)
    expect(reports).toEqual([
      {
        runId: RUN,
        stepId: 'build',
        attempt: 1,
        outcome: 'succeeded',
        summary: 'The agent finished its turn in a Dev session on this computer.',
        outputReference: 'dev-session:ses_1',
      },
    ])
    expect(await worker.control.status(WORKSPACE)).toMatchObject({
      enabled: true,
      worktreeId: 'wt_1',
      last: { stepId: 'build', outcome: 'succeeded' },
    })
  })

  test('a run that fails fails the step with a code, and a refused launch says it could not start', async () => {
    const failed = harness({ chosen: 'wt_1', states: ['working', 'failed'] })
    await failed.worker.tick()
    expect(failed.reports[0]).toMatchObject({
      outcome: 'failed',
      failureCode: 'STEP_AGENT_FAILED',
      outputReference: 'dev-session:ses_1',
    })
    const refused = harness({ chosen: 'wt_1', refuse: 'dev.session.launchDefault' })
    await refused.worker.tick()
    expect(refused.reports[0]).toMatchObject({
      outcome: 'failed',
      failureCode: 'STEP_LAUNCH_REFUSED',
    })
    const gone = harness({ chosen: 'wt_9' })
    await gone.worker.tick()
    expect(gone.reports[0]).toMatchObject({
      outcome: 'failed',
      failureCode: 'STEP_CHECKOUT_MISSING',
    })
  })

  test('a run still working near the end of its lease is reported as timed out', async () => {
    const { worker, reports } = harness({ chosen: 'wt_1', states: [] })
    await worker.tick()
    expect(reports[0]).toMatchObject({ outcome: 'failed', failureCode: 'STEP_TIMED_OUT' })
  })

  test('waiting for input before ever working counts only after a grace period', async () => {
    const { worker, reports } = harness({
      chosen: 'wt_1',
      states: Array.from({ length: 30 }, () => 'awaiting_input'),
    })
    await worker.tick()
    expect(reports[0]).toMatchObject({ outcome: 'succeeded' })
  })

  test('a malformed claim is not run, and no claim means nothing happens', async () => {
    const malformed = harness({ chosen: 'wt_1', claims: [{ ...claim(), runId: '../x' }] })
    await malformed.worker.tick()
    expect(malformed.commands).toEqual([])
    const none = harness({ chosen: 'wt_1', claims: [] })
    await none.worker.tick()
    expect(none.commands).toEqual([])
  })

  test('the window lists checkouts and picks only one that exists here', async () => {
    const { worker, saved } = harness()
    expect(await worker.control.checkouts(WORKSPACE)).toEqual({
      checkouts: [
        { worktreeId: 'wt_1', label: 'adea' },
        { worktreeId: 'wt_2', label: 'Release' },
      ],
    })
    await expect(worker.control.configure(WORKSPACE, { worktreeId: 'wt_9' })).rejects.toThrow(
      'invalid_request'
    )
    expect(await worker.control.configure(WORKSPACE, { worktreeId: 'wt_2' })).toMatchObject({
      enabled: true,
      worktreeId: 'wt_2',
    })
    expect(await worker.control.configure(WORKSPACE, { worktreeId: null })).toEqual({
      enabled: false,
    })
    expect(saved).toEqual([
      { v: 1, workspaces: { [WORKSPACE]: { worktreeId: 'wt_2' } } },
      { v: 1, workspaces: {} },
    ])
  })
})
