// Session history's Resume (adea#450): "All sessions" recorded a new generation and started no
// process, and the Runs list never offered Resume at all. Both now start the agent again in a
// terminal, as the Agents panel does, and show it.
import { afterAll, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type {
  DevCommand,
  DevReply,
  DevStreamFrame,
  HarnessRun,
  RuntimeEvent,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { encodeCbor } from '@adea-ai/types/dev-runtime-wire'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { SessionHistorySection } = await import('../src/history/session-history-section')
const { isResumable } = await import('../src/history/run-history-model')
const { newestRun } = await import('../src/history/turns-model')
const { harnessResume } = await import('../src/agents/harness-status-model')
type DevUtilityContext = import('../src/utility-context').DevUtilityContext
const { pause, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const run = {
  id: 'run-1',
  scope: SCOPE,
  runtimeSessionId: 'session-1',
  installationId: 'inst-1',
  agentProfile: { id: 'profile-1', version: 1 },
  terminalId: 'term-1',
  nativeConversationId: 'c-1',
  state: 'cancelled',
  startedAt: '2026-12-22T10:00:00.000Z',
  generation: 1,
  version: 3,
} as unknown as HarnessRun
const session = {
  id: 'session-1',
  scope: SCOPE,
  projectId: 'project-1',
  displayName: 'Fix the build',
  generation: 4,
  projection: 'structured',
  archived: false,
}

// One recorded prompt: "All sessions" lists only sessions with something to show.
const prompt = {
  schemaVersion: 1,
  eventId: 'event-1',
  runtimeSessionId: 'session-1',
  generation: 4,
  seq: '1',
  occurredAt: '2026-12-22T10:00:00.000Z',
  receivedAt: '2026-12-22T10:00:00.000Z',
  source: 'host',
  sourceEventId: 'source-1',
  confidence: 'authoritative',
  classification: 'workspace_metadata',
  kind: 'turn.user_input',
  payload: { text: 'fix the build' },
} as RuntimeEvent

const historyPage = (generation: number, held: readonly RuntimeEvent[]) => {
  const items = held.filter((event) => event.generation === generation)
  return {
    runtimeSessionId: 'session-1',
    generation,
    beforeSequence: items.length > 0 ? '2' : '1',
    retainedFromSequence: items.length > 0 ? '1' : null,
    retainedThroughSequence: items.length > 0 ? '1' : null,
    historyStart: items.length > 0 ? 'generation_start' : 'unavailable',
    items,
  }
}

function mount(
  options: {
    runs?: HarnessRun[]
    refuse?: boolean
    capabilities?: string[]
    /** The prompt was recorded two generations ago: the session was stopped since. */
    promptedBefore?: boolean
  } = {}
) {
  const earlier = { ...prompt, generation: 2 } as RuntimeEvent
  const stopped = {
    ...prompt,
    eventId: 'event-2',
    sourceEventId: 'source-2',
    kind: 'run.cancelled',
    payload: { harnessRunId: 'run-1' },
  } as RuntimeEvent
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const reply = {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
      }
      if (options.refuse && command.operation === 'dev.session.launchHarness')
        return {
          ...reply,
          ok: false,
          error: { code: 'invalid_state', retryable: false, message: 'close the terminal first' },
        } as unknown as DevReply
      const value =
        command.operation === 'dev.harness.runs'
          ? { items: options.runs ?? [run] }
          : command.operation === 'dev.session.list'
            ? { items: [session] }
            : command.operation === 'dev.session.get'
              ? session
              : command.operation === 'dev.session.launchHarness'
                ? { id: 'run-2', terminalId: 'term-2' }
                : command.operation === 'dev.session.history'
                  ? historyPage(
                      (command.body as { generation: number }).generation,
                      options.promptedBefore ? [earlier] : []
                    )
                  : command.operation === 'dev.session.events'
                    ? {
                        resource: { generation: 4 },
                        fromSequence: '0',
                        runtimeSessionId: 'session-1',
                      }
                    : {
                        items: options.capabilities
                          ? [{ id: 'inst-1', capabilities: options.capabilities }]
                          : [],
                        scope: SCOPE,
                        freshness: [],
                      }
      return { ...reply, ok: true, value } as unknown as DevReply
    },
    streams: () => ({
      connect: (_grant: unknown, handlers: { onFrame(frame: DevStreamFrame): void }) => {
        setTimeout(() => {
          const held = options.promptedBefore ? stopped : prompt
          handlers.onFrame({ type: 'data', sequence: '1', bytes: encodeCbor(held) } as never)
          handlers.onFrame({
            type: 'heartbeat',
            observedAt: '2026-12-22T10:00:10.000Z',
            throughSequence: '1',
          } as never)
        }, 5)
        return { open: true, send: () => undefined, close: () => undefined }
      },
    }),
  }
  const context = () =>
    ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 4,
      revision: 1,
    }) as unknown as DevUtilityContext
  const opened: unknown[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <SessionHistorySection context={context} onOpenSession={(target) => opened.push(target)} />
      </Loading>
    ),
    container
  )
  const buttons = () => [...container.querySelectorAll<HTMLElement>('button, [role="tab"]')]
  return {
    commands,
    opened,
    container,
    find: (name: string) =>
      buttons().find(
        (item) => item.textContent?.trim() === name || item.getAttribute('aria-label') === name
      ),
    dispose() {
      dispose()
      container.remove()
      window.localStorage.clear()
    },
  }
}
const launches = (commands: readonly DevCommand[]) =>
  commands.filter((command) => command.operation === 'dev.session.launchHarness')
const terminal = {
  projectId: 'project-1',
  runtimeSessionId: 'session-1',
  terminalId: 'term-2',
  agent: true,
}

test('the Runs list resumes an ended run in a terminal', async () => {
  const pane = mount()
  await until(() => pane.find('Runs') !== undefined, 'the Runs tab')
  pane.find('Runs')!.click()
  await until(() => pane.find('Resume harness run generation 1') !== undefined, 'Resume')
  pane.find('Resume harness run generation 1')!.click()
  await until(() => pane.opened.length > 0, 'the reopened terminal')
  expect(pane.opened).toEqual([terminal])
  expect(launches(pane.commands).map((command) => command.body)).toEqual([
    expect.objectContaining({
      attachTerminal: true,
      expectedGeneration: 4,
      resumeFromHarnessRunId: 'run-1',
    }),
  ])
  pane.dispose()
})

test('the Runs list says why when the harness cannot resume', async () => {
  const pane = mount({ capabilities: ['launch'] })
  await until(() => pane.find('Runs') !== undefined, 'the Runs tab')
  pane.find('Runs')!.click()
  await until(
    () => pane.container.textContent!.includes('This harness cannot resume a run'),
    'the reason'
  )
  expect(pane.find('Resume harness run generation 1')).toBeUndefined()
  pane.dispose()
})

test('the Runs list offers no Resume while an agent works in the session', async () => {
  // Started again by a launch: generation 1 like the first, and fewer changes than it.
  const live = {
    ...run,
    id: 'run-2',
    state: 'working',
    startedAt: '2026-12-22T11:00:00.000Z',
    version: 1,
  } as HarnessRun
  expect(newestRun([run, live])?.id).toBe('run-2')
  const pane = mount({ runs: [run, live] })
  await until(() => pane.find('Runs') !== undefined, 'the Runs tab')
  pane.find('Runs')!.click()
  await until(() => pane.container.textContent!.includes('gen 1'), 'the runs')
  expect(pane.find('Resume harness run generation 1')).toBeUndefined()
  pane.dispose()
})

test('Resume appears when the agent ends while the pane is open', async () => {
  jest.useFakeTimers()
  try {
    const runs = [{ ...run, state: 'working' } as HarnessRun]
    const pane = mount({ runs })
    await until(() => pane.find('Runs') !== undefined, 'the Runs tab')
    pane.find('Runs')!.click()
    await until(() => pane.container.textContent!.includes('gen 1'), 'the runs')
    expect(pane.find('Resume harness run generation 1')).toBeUndefined()
    runs[0] = run
    await pause(6_000)
    expect(pane.find('Resume harness run generation 1')).toBeDefined()
    pane.dispose()
  } finally {
    jest.useRealTimers()
  }
})

test('All sessions resumes in a terminal, and never only records a generation', async () => {
  window.localStorage.setItem('adea.dev.history.scope.v1', 'all')
  const pane = mount({ runs: [{ ...run, state: 'completed' } as HarnessRun] })
  await until(() => pane.find('Resume Fix the build') !== undefined, 'Resume')
  pane.find('Resume Fix the build')!.click()
  // The confirmation's own button; the row's is labelled with the session.
  const confirm = () =>
    [...pane.container.querySelectorAll('button')].find(
      (item) => item.textContent?.trim() === 'Resume' && !item.hasAttribute('aria-label')
    )
  await until(() => confirm() !== undefined, 'the confirmation')
  confirm()!.click()
  await until(() => pane.opened.length > 0, 'the reopened terminal')
  expect(pane.opened).toEqual([terminal])
  expect(launches(pane.commands)).toHaveLength(1)
  expect(pane.commands.some((command) => command.operation === 'dev.session.resumeHarness')).toBe(
    false
  )
  pane.dispose()
})

test('All sessions lists a stopped session by the prompt from before the stop (adea#488)', async () => {
  window.localStorage.setItem('adea.dev.history.scope.v1', 'all')
  const pane = mount({ promptedBefore: true })
  await until(() => pane.find('Resume Fix the build') !== undefined, 'Resume')
  expect(pane.container.textContent).toContain('fix the build')
  const reads = pane.commands.filter((command) => command.operation === 'dev.session.history')
  // Each read is authorized by the current generation and names the earlier one it wants.
  expect(reads.map((command) => [command.resource?.generation, command.body])).toEqual(
    [3, 2].map((generation) => [
      4,
      { runtimeSessionId: 'session-1', expectedGeneration: 4, generation, limit: 500 },
    ])
  )
  pane.dispose()
})

test('a stopped run can be resumed only when it recorded a conversation', () => {
  const without = { ...run, nativeConversationId: undefined } as HarnessRun
  expect([isResumable(run), isResumable(without)]).toEqual([true, false])
  expect([harnessResume(run), harnessResume(without)]).toEqual([{ kind: 'available' }, undefined])
})
