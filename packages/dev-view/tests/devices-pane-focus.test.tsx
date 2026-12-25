// A device's Start turns into Stop once its session is up. They were two buttons, so the pressed
// one went away with the keyboard's place, and every row's button was named only "Start".
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { DevicesPane } = await import('../src/devices/devices-pane')
const { until } = await import('./until')
type DevUtilityContext = import('../src/utility-context').DevUtilityContext

afterAll(() => GlobalRegistrator.unregister())

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

test('Start names its device and keeps focus when it turns into Stop', async () => {
  const sessions: unknown[] = []
  const answer = (command: DevCommand): unknown[] => {
    if (command.operation === 'dev.device.list')
      return ['Pixel 9', 'Pixel Fold'].map((name) => ({
        id: name,
        name,
        kind: 'android_emulator',
        platform: 'android',
        state: 'available',
        generation: 1,
      }))
    if (command.operation === 'dev.device.capabilities')
      return ['ios', 'android'].map((platform) => ({ platform, state: 'available' }))
    if (command.operation === 'dev.device.start')
      sessions.push({
        id: 'device-session-1',
        scope: SCOPE,
        runtimeSessionId: 'session-1',
        inventoryId: (command.body as { inventoryId: string }).inventoryId,
        kind: 'android_emulator',
        state: 'attached',
        generation: 1,
      })
    if (command.operation === 'dev.device.stop') sessions.length = 0
    return [...sessions]
  }
  const runtime = {
    state: () => ({ status: 'ready' }),
    execute: async (command: DevCommand): Promise<DevReply> =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value: { items: answer(command) },
      }) as DevReply,
  }
  const context = () =>
    ({
      view: 'dev',
      runtime,
      scope: SCOPE,
      projectId: 'project-1',
      runtimeSessionId: 'session-1',
      sessionGeneration: 1,
      revision: 1,
    }) as unknown as DevUtilityContext
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={null}>
        <DevicesPane context={context} />
      </Loading>
    ),
    container
  )
  const named = (name: string) =>
    [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)

  await until(() => named('Start Pixel Fold') !== undefined, 'the devices')
  named('Start Pixel Fold')!.focus()
  named('Start Pixel Fold')!.click()
  await until(() => named('Stop Pixel Fold') !== undefined, 'the started device')
  expect(document.activeElement === named('Stop Pixel Fold')).toBe(true)
  named('Stop Pixel Fold')!.click()
  await until(() => named('Start Pixel Fold') !== undefined, 'the stopped device')
  expect(document.activeElement === named('Start Pixel Fold')).toBe(true)
  dispose()
  container.remove()
})
