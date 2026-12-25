// Stopping an agent ends its processes (adea#446). On a real device a cancelled automation's agent
// and its `sleep` worked on for minutes: the step worker named the generation the session was
// created with, which the launch itself had moved on, and a stop that did reach the host only wrote
// the run off without ending anything. Fakes that answered the stop hid both. Real host, real Herdr
// Core, real bash, a real agent process with a command of its own; only the automation host is faked.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DevCommand } from '../../../packages/types/src/dev-runtime'
import type { AutomationStepReport } from '../shell/src/pi-device/local-automations'
import type { PiDeviceLocalHost } from '../shell/src/pi-device/local-credentials'
import { createAutomationStepWorker } from '../shell/src/pi-device/automation-step-worker'
import { createStdioAcpDriver } from '../shell/src/dev-runtime/harness/acp-stdio-driver'
import { endProcessTree, processTree } from '../shell/src/dev-runtime/harness/process-tree'
import { commandFor, okValue } from './fixtures/dev-runtime-commands'
import { outlastShellRecovery } from './fixtures/real-core'
import {
  SCOPE,
  addProject,
  boot,
  launchHarness,
  newSession,
  waitFor,
  type App,
} from './fixtures/session-terminals'

/** Whether `pid` still runs; a zombie only waits for its parent to read its status. */
const processAlive = (pid: number) => {
  const stat = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
    .stdout.toString()
    .trim()
  return stat !== '' && !stat.startsWith('Z')
}

const RUN = 'uwr_01K9Z4M2Q8W6T3N5R7V1X0B2CD'

/**
 * An agent mid-turn that will not leave on a hangup: it runs one command as its child, and one in a
 * session of its own, as Claude Code runs its shell tool. Each start adds a line of the three pids.
 */
const agentScript = (pids: string) => `#!/bin/bash
export PATH=/usr/bin:/bin
trap '' HUP
sleep 600 &
child=$!
setsid sleep 600 &
own=$!
echo "$$ $child $own" >> '${pids}'
wait
`

async function bootAgent() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'adea-agent-stop-')))
  const pids = join(folder, 'pids')
  const app = await boot({ agent: agentScript(pids) })
  const starts = () =>
    existsSync(pids)
      ? readFileSync(pids, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split(' ').map(Number))
      : []
  return {
    app,
    starts,
    async dispose() {
      for (const pid of starts().flat())
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // Ended, as it should have.
        }
      await app.dispose()
      rmSync(folder, { recursive: true, force: true })
    },
  }
}

const history = (app: App) => app.host.harness!.history

/** The step worker on that host, with one step to run and an automation host that is faked. */
function workerOn(
  app: App,
  worktreeId: string,
  options: { watchEveryMs?: number; settings?: { value: unknown }; claims?: number } = {}
) {
  let claims = options.claims ?? 1
  const settings = options.settings ?? {
    value: { v: 1, workspaces: { [SCOPE.workspaceId]: { worktreeId } } } as unknown,
  }
  // The worker asks the host for the run's state every five seconds of its clock.
  const state = { run: 'running', clockAheadMs: 0 }
  const reports: AutomationStepReport[] = []
  const cancelled: string[] = []
  const logs: string[] = []
  const commands: DevCommand[] = []
  const worker = createAutomationStepWorker({
    now: () => Date.now() + state.clockAheadMs,
    host: () =>
      ({ workspaceId: SCOPE.workspaceId, ready: () => true }) as unknown as PiDeviceLocalHost,
    log: (line) => logs.push(line),
    settings: { load: () => settings.value, save: (value) => void (settings.value = value) },
    lane: {
      claim: async () =>
        claims-- > 0
          ? {
              runId: RUN,
              workflowId: 'uwf_01K9Z4M2Q8W6T3N5R7V1X0B2CD',
              stepId: 'build',
              title: 'Build it',
              prompt: 'Run a long command.',
              attempt: 1,
              leaseExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
            }
          : undefined,
      builtIn: async () => undefined,
      readRun: async () => ({ state: state.run, steps: [] }),
      cancelRun: async (_workspaceId, runId) => void cancelled.push(runId),
      report: async (_workspaceId, report) => void reports.push(report),
    },
    dev: {
      scope: () => SCOPE,
      dispatch: (command) => {
        commands.push(command)
        return app.execute(command)
      },
    },
    watchEveryMs: options.watchEveryMs ?? 200,
  })
  return { worker, state, reports, cancelled, logs, commands, settings }
}

const gone = (pids: readonly number[], what: string, timeoutMs = 10_000) =>
  waitFor(() => (pids.some(processAlive) ? undefined : true), what, timeoutMs)

describe('stopping an agent ends its processes (adea#446)', () => {
  test('a run cancelled on the host really stops its agent, and nothing starts again', async () => {
    const rig = await bootAgent()
    try {
      const project = await addProject(rig.app, 'app')
      const step = workerOn(rig.app, project.primary.id)
      const pass = step.worker.tick()
      const pids = await waitFor(() => rig.starts()[0], 'the agent to start', 30_000)
      expect(pids.every(processAlive)).toBe(true)
      step.state.run = 'cancelled'
      await waitFor(
        () => step.commands.find((command) => command.operation === 'dev.harness.runs'),
        'the worker to watch the agent'
      )
      step.state.clockAheadMs = 5_000
      await gone(pids, 'the agent and its commands to end')
      await pass
      expect(step.logs.filter((line) => line.includes('did not stop'))).toEqual([])
      expect(
        history(rig.app)
          .list()
          .map((run) => run.state)
      ).toEqual(['cancelled'])
      expect(step.reports).toEqual([])
      await step.worker.tick()
      await outlastShellRecovery(rig.app.core.host)
      expect(rig.starts()).toHaveLength(1)
    } finally {
      await rig.dispose()
    }
  }, 90_000)

  test('Stop in Dev ends the agent, and its automation reads Cancelled', async () => {
    const rig = await bootAgent()
    try {
      const project = await addProject(rig.app, 'app')
      const step = workerOn(rig.app, project.primary.id)
      const pass = step.worker.tick()
      const pids = await waitFor(() => rig.starts()[0], 'the agent to start', 30_000)
      const run = history(rig.app).list()[0]!
      const session = rig.app.host.projectSession!.getSession(run.runtimeSessionId)!
      const stopped = okValue(
        await rig.app.execute(
          commandFor(
            'dev.session.cancelHarness',
            SCOPE,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              harnessRunId: run.id,
            },
            {
              resource: { kind: 'runtime_session', id: session.id, generation: session.generation },
            }
          )
        )
      )
      // The answer comes once the processes are gone, so the panel never says so too early.
      expect(stopped.state).toBe('cancelled')
      expect(pids.filter(processAlive)).toEqual([])
      await pass
      expect(step.cancelled).toEqual([RUN])
      expect(step.reports).toEqual([])
      expect(rig.starts()).toHaveLength(1)
    } finally {
      await rig.dispose()
    }
  }, 90_000)

  test('an agent that outlived the app is stopped before its step is handed back', async () => {
    const rig = await bootAgent()
    try {
      const project = await addProject(rig.app, 'app')
      // The app is killed: this worker never looks again.
      const before = workerOn(rig.app, project.primary.id, { watchEveryMs: 10 * 60_000 })
      void before.worker.tick()
      const pids = await waitFor(() => rig.starts()[0], 'the agent to start', 30_000)
      await waitFor(
        () => (JSON.stringify(before.settings.value).includes('harnessRunId') ? true : undefined),
        'the attempt to name its agent'
      )
      before.worker.stop()
      expect(pids.every(processAlive)).toBe(true)
      const after = workerOn(rig.app, project.primary.id, {
        settings: before.settings,
        claims: 0,
      })
      await after.worker.tick()
      expect(pids.filter(processAlive)).toEqual([])
      expect(after.reports).toEqual([
        expect.objectContaining({ runId: RUN, failureCode: 'STEP_WORKER_STOPPED' }),
      ])
      expect(after.settings.value).not.toHaveProperty('held')
    } finally {
      await rig.dispose()
    }
  }, 90_000)

  test("stopping one session's agent leaves another session's alone", async () => {
    const rig = await bootAgent()
    try {
      const project = await addProject(rig.app, 'app')
      const first = await newSession(rig.app, project.projectId, project.primary)
      const run = okValue(await launchHarness(rig.app, first)) as { id: string }
      const mine = await waitFor(() => rig.starts()[0], 'the first agent', 30_000)
      const second = await newSession(rig.app, project.projectId, project.primary)
      okValue(await launchHarness(rig.app, second))
      const other = await waitFor(() => rig.starts()[1], 'the second agent', 30_000)
      const session = rig.app.host.projectSession!.getSession(first.id)!
      const resource = {
        kind: 'runtime_session' as const,
        id: session.id,
        generation: session.generation,
      }
      okValue(
        await rig.app.execute(
          commandFor(
            'dev.session.cancelHarness',
            SCOPE,
            {
              runtimeSessionId: session.id,
              expectedGeneration: session.generation,
              harnessRunId: run.id,
            },
            { resource }
          )
        )
      )
      expect(mine.filter(processAlive)).toEqual([])
      expect(other.every(processAlive)).toBe(true)
    } finally {
      await rig.dispose()
    }
  }, 90_000)

  test('closing a structured harness ends the commands it left in a session of their own', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'adea-agent-stop-acp-')))
    const pidFile = join(folder, 'pid')
    const script = `
const { spawn } = require('node:child_process')
const { writeFileSync } = require('node:fs')
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1)
    const result = m.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 's1' }
    if (m.method === 'session/new')
      writeFileSync(${JSON.stringify(pidFile)}, String(spawn('sleep', ['600'], { detached: true, stdio: 'ignore' }).pid))
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n')
  }
})
`
    let pid: number | undefined
    try {
      const driver = createStdioAcpDriver({
        launchFor: () => ({ argv: [process.execPath, '-e', script], env: {} }),
      })
      const spawned = await driver.spawn({
        connectionId: 'c1',
        runtimeSessionId: 's',
        installation: { id: 'i', family: 'opencode', capabilities: [] } as never,
        cwd: folder,
      })
      expect(spawned.ok).toBe(true)
      pid = Number(readFileSync(pidFile, 'utf8'))
      expect(processAlive(pid)).toBe(true)
      await driver.close({ connectionId: 'c1', processIdentity: '' })
      expect(processAlive(pid)).toBe(false)
    } finally {
      if (pid !== undefined && processAlive(pid)) process.kill(pid, 'SIGKILL')
      rmSync(folder, { recursive: true, force: true })
    }
  }, 30_000)

  test("Codex's shared app-server is spared, a process that ignores the stop is not", async () => {
    // `exec -a` names the daemon as Codex names it; the shell above it is the TUI.
    const child = Bun.spawn(
      [
        'bash',
        '-c',
        `(exec -a 'codex app-server' sleep 600) & echo $!; bash -c "trap '' TERM; echo \\$\\$; while :; do sleep 0.1; done" & wait`,
      ],
      { stdout: 'pipe' }
    )
    const reader = child.stdout.getReader()
    let text = ''
    while (text.trim().split('\n').length < 2)
      text += new TextDecoder().decode((await reader.read()).value)
    const [first, second] = text.trim().split('\n').map(Number) as [number, number]
    const nameOf = (pid: number) =>
      Bun.spawnSync(['ps', '-o', 'args=', '-p', String(pid)]).stdout.toString()
    const [daemon, stubborn] = nameOf(first).includes('app-server')
      ? [first, second]
      : [second, first]
    try {
      expect(await endProcessTree(await processTree(child.pid))).toBe(true)
      expect(processAlive(stubborn)).toBe(false)
      expect(processAlive(daemon)).toBe(true)
    } finally {
      for (const pid of [daemon, stubborn]) if (processAlive(pid)) process.kill(pid, 'SIGKILL')
    }
  }, 30_000)
})
