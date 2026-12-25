// Activity's Stop (adea#488): a Resume moved the session to a new generation, and Stop sent the one
// the window had read before it, so the runtime refused it until a reload.
import { afterAll, expect, jest, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, HarnessRun, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { ActivityPane } = await import('../src/resources/activity-pane')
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
  id: 'run-2',
  scope: SCOPE,
  runtimeSessionId: 'session-1',
  installationId: 'inst-1',
  agentProfile: { id: 'profile-1', version: 1 },
  state: 'working',
  startedAt: '2026-12-22T10:00:00.000Z',
  generation: 1,
  version: 1,
} as unknown as HarnessRun

test('Stop names the generation the session is at now, not the one the window read', async () => {
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value =
        command.operation === 'dev.harness.runs'
          ? { items: [run] }
          : command.operation === 'dev.session.list'
            ? { items: [{ id: 'session-1', scope: SCOPE, generation: 5 }] }
            : { ...run, state: 'cancelled' }
      return { ok: true, operation: command.operation, value } as unknown as DevReply
    },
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
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <ActivityPane context={context} />
      </Loading>
    ),
    container
  )
  const stop = () => container.querySelector<HTMLButtonElement>('button[title="Cancel this run"]')
  await until(() => stop() !== null, 'Stop')
  // Runs of two agents must not both read as just Stop.
  expect(stop()!.getAttribute('aria-label')).toMatch(/^Stop \S/)
  stop()!.click()
  const sent = () => commands.find((command) => command.operation === 'dev.session.cancelHarness')
  await until(() => sent() !== undefined, 'the stop')
  expect(sent()!.body).toEqual({
    runtimeSessionId: 'session-1',
    expectedGeneration: 5,
    harnessRunId: 'run-2',
  })
  expect(sent()!.resource).toEqual({ kind: 'runtime_session', id: 'session-1', generation: 5 })
  dispose()
  container.remove()
})

test('an agent that ends by itself loses its Stop, and a failed re-read keeps the list', async () => {
  jest.useFakeTimers()
  let state = 'working'
  let failing = false
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> =>
      (failing
        ? { ok: false, error: { code: 'unavailable', message: 'busy', retryable: true } }
        : {
            ok: true,
            operation: command.operation,
            value: { items: [{ ...run, state }] },
          }) as unknown as DevReply,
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
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <ActivityPane context={context} />
      </Loading>
    ),
    container
  )
  const stop = () => container.querySelector('button[title="Cancel this run"]')
  try {
    await until(() => stop() !== null, 'Stop')
    failing = true
    await pause(6_000)
    expect(stop()).not.toBeNull()
    failing = false
    state = 'completed'
    await pause(6_000)
    expect(stop()).toBeNull()
  } finally {
    dispose()
    container.remove()
    jest.useRealTimers()
  }
})

test('Stop keeps the focus while it works, and the row takes it once Stop is gone', async () => {
  let state = 'working'
  const cancelling = Promise.withResolvers<void>()
  let cancels = 0
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> => {
      if (command.operation === 'dev.session.cancelHarness') {
        cancels += 1
        await cancelling.promise
        state = 'cancelled'
      }
      const value =
        command.operation === 'dev.session.list'
          ? { items: [{ id: 'session-1', scope: SCOPE, generation: 4 }] }
          : { items: [{ ...run, state }] }
      return { ok: true, operation: command.operation, value } as unknown as DevReply
    },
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
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <ActivityPane context={context} />
      </Loading>
    ),
    container
  )
  const stop = () => container.querySelector<HTMLButtonElement>('button[title="Cancel this run"]')
  try {
    await until(() => stop() !== null, 'Stop')
    const button = stop()!
    button.focus()
    button.click()
    await until(() => cancels === 1, 'the stop')
    // A natively disabled button drops the focus to the page.
    expect(button.disabled).toBe(false)
    expect(button.getAttribute('aria-disabled')).toBe('true')
    button.click()
    await pause(20)
    expect(cancels).toBe(1)
    cancelling.resolve()
    await until(() => stop() === null, 'Stop to go')
    await until(() => document.activeElement !== document.body, 'the focus to land')
    expect(document.activeElement!.tagName).toBe('LI')
    expect(document.activeElement!.textContent).toContain('Cancelled')
  } finally {
    dispose()
    container.remove()
  }
})
