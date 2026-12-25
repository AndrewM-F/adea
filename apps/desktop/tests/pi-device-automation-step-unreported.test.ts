// A step that ended while the agent host could not be reached (it restarts, or updates) is
// reported as it ended once the host is back. Handing it back instead would run it a second time:
// the same agent work, in the same checkout.
import { describe, expect, test } from 'bun:test'

import type { DevCommand, DevReply, Scope } from '../../../packages/types/src/dev-runtime'
import { createAutomationStepWorker } from '../shell/src/pi-device/automation-step-worker'
import {
  AutomationRefusal,
  type AutomationStepReport,
} from '../shell/src/pi-device/local-automations'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'

const WORKSPACE = 'workspace-1'
const RUN = `uwr_${'0'.repeat(26)}`
const START = Date.parse('2026-01-01T09:00:00.000Z')
const LEASE_MS = 30 * 60_000

/**
 * An agent host with one queued step, kept across restarts of the app. As the Control Plane does,
 * it queues a step again only when the step is handed back as STEP_WORKER_STOPPED.
 */
function machine() {
  let clock = START
  let attempt = 0
  let queued = true
  let reachable = true
  let agentEnds: 'awaiting_input' | 'failed' = 'awaiting_input'
  let settings: unknown = { v: 1, workspaces: { [WORKSPACE]: { worktreeId: 'wt_1' } } }
  let launches = 0
  const reports: AutomationStepReport[] = []
  const values = (command: DevCommand): unknown => {
    switch (command.operation) {
      case 'dev.worktree.list':
        return {
          items: [
            { id: 'wt_1', projectId: 'prj_1', repoId: 'repo_1', canonicalRoot: '/somewhere' },
          ],
        }
      case 'dev.session.create':
        return { id: 'ses_1', generation: 1 }
      case 'dev.session.launchDefault':
        launches += 1
        return { id: `hrn_${launches}`, state: 'starting' }
      case 'dev.harness.runs':
        // The turn ends after the first-turn grace, and the host is gone by then.
        return { items: [{ id: `hrn_${launches}`, state: agentEnds }] }
      default:
        return {}
    }
  }
  const startApp = () =>
    createAutomationStepWorker({
      host: () => ({ workspaceId: WORKSPACE, ready: () => true }) as unknown as PiDeviceLocalHost,
      settings: {
        load: () => settings,
        save: (value) => void (settings = JSON.parse(JSON.stringify(value))),
      },
      lane: {
        claim: async () => {
          if (!queued) return undefined
          queued = false
          attempt += 1
          return {
            workflowId: `uwf_${'0'.repeat(26)}`,
            runId: RUN,
            stepId: 'build',
            title: 'Build',
            prompt: 'Build it.',
            attempt,
            leaseExpiresAt: new Date(clock + LEASE_MS).toISOString(),
          }
        },
        builtIn: async () => undefined,
        readRun: async () => ({ state: 'running', steps: [] }),
        cancelRun: async () => undefined,
        report: async (_workspaceId, report) => {
          if (!reachable) throw new AutomationRefusal('pi_device_unavailable')
          reports.push(report)
          if (report.failureCode === 'STEP_WORKER_STOPPED') queued = true
        },
      },
      dev: {
        scope: () => ({ workspaceId: WORKSPACE }) as unknown as Scope,
        dispatch: async (command) =>
          ({
            schemaVersion: 1,
            operation: command.operation,
            requestId: command.requestId,
            ok: true,
            value: values(command),
            observedAt: new Date(clock).toISOString(),
          }) as DevReply,
      },
      now: () => clock,
      sleep: async (ms) => void (clock += ms),
    })
  return {
    startApp,
    reports,
    launches: () => launches,
    held: () => (settings as { held?: unknown }).held,
    setReachable: (next: boolean) => void (reachable = next),
    agentFails: () => void (agentEnds = 'failed'),
    advance: (ms: number) => void (clock += ms),
  }
}

describe('a step that ended while the host was away', () => {
  test('is reported as done once the host is back, and its agent never runs again', async () => {
    const host = machine()
    const worker = host.startApp()
    host.setReachable(false)
    await worker.tick()
    expect(host.launches()).toBe(1)
    // Still away: the outcome keeps waiting, and no other step is claimed meanwhile.
    await worker.tick()
    expect(host.reports).toEqual([])
    host.setReachable(true)
    await worker.tick()
    await worker.tick()
    expect(host.reports).toEqual([
      expect.objectContaining({
        runId: RUN,
        attempt: 1,
        outcome: 'succeeded',
        outputReference: 'dev-session:ses_1',
      }),
    ])
    expect(host.launches()).toBe(1)
    expect(host.held()).toBeUndefined()
  })

  test('is reported the same after the app restarts in between', async () => {
    const host = machine()
    host.setReachable(false)
    await host.startApp().tick()
    host.setReachable(true)
    const restarted = host.startApp()
    await restarted.tick()
    await restarted.tick()
    expect(host.reports.map((report) => report.outcome)).toEqual(['succeeded'])
    expect(host.launches()).toBe(1)
  })

  test('keeps its failure, so the host counts the attempt instead of starting over for free', async () => {
    const host = machine()
    host.agentFails()
    const worker = host.startApp()
    host.setReachable(false)
    await worker.tick()
    host.setReachable(true)
    await worker.tick()
    expect(host.reports).toEqual([
      expect.objectContaining({ outcome: 'failed', failureCode: 'STEP_AGENT_FAILED' }),
    ])
  })

  test('is still reported once the lease has lapsed, for the host to take or refuse', async () => {
    const host = machine()
    const worker = host.startApp()
    host.setReachable(false)
    await worker.tick()
    host.advance(LEASE_MS)
    host.setReachable(true)
    await worker.tick()
    expect(host.reports).toEqual([expect.objectContaining({ attempt: 1, outcome: 'succeeded' })])
    expect(host.held()).toBeUndefined()
  })
})
