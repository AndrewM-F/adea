// Settings › Machines › SSH renders the same machines as the Agents pane, read under the local
// runtime's preference scope (Settings has no Dev session), with Add machine as its action. The
// DOM is registered before Solid loads because its browser build decides what it is when imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { MachinesSettings } = await import('../src/machines')
type DevRuntimeService = import('../src/platform').DevRuntimeService

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = async () => {
  for (let index = 0; index < 6; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

function mount(runtime: DevRuntimeService | undefined) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<p>Loading</p>}>
        <MachinesSettings runtime={runtime} />
      </Loading>
    ),
    container
  )
  return { container, dispose: () => (dispose(), container.remove()) }
}

test('lists the runtime’s machines under its preference scope, with Add machine', async () => {
  const commands: DevCommand[] = []
  const runtime = {
    ready: Promise.resolve(),
    state: () => ({ status: 'ready' }),
    preferenceScope: () => SCOPE,
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value =
        command.operation === 'dev.machine.list'
          ? {
              items: [
                {
                  name: 'devbox',
                  hostname: '10.0.0.4',
                  state: 'connected',
                  version: '0.1.16',
                  temporary: false,
                },
              ],
            }
          : { items: [] }
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value,
      } as DevReply
    },
  } as unknown as DevRuntimeService
  const { container, dispose } = mount(runtime)
  await settle()
  const section = container.querySelector('[aria-label="SSH and direct machines"]')
  expect(section).not.toBeNull()
  expect(section!.textContent).toContain('devbox')
  expect(
    [...section!.querySelectorAll('button')].some((button) => button.textContent === 'Add machine')
  ).toBe(true)
  // Settings is its own page: no link back to itself.
  expect(section!.textContent).not.toContain('Manage')
  const list = commands.find((command) => command.operation === 'dev.machine.list')
  expect(list?.scope).toEqual(SCOPE)
  dispose()
})

test('without the local runtime it says so instead of an empty list', async () => {
  const { container, dispose } = mount(undefined)
  await settle()
  expect(container.textContent).toContain('SSH and direct machines need the local runtime.')
  dispose()
})
