// The Agents pane's sections sit under one Loading boundary in the utility host, inside one
// scroller. Their controllers re-read after every action (a rescan, a reconnect) by bumping a tick
// in the resource's source; each re-read used to suspend that boundary, which swapped the whole
// pane for its placeholder and back and reset the scroller. The DOM is registered before Solid
// loads because its browser build decides what it is when it is imported.
import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { For, Loading } = await import('solid-js')
const { createMachinesController } = await import('../src/machines/machines-controller')
const { createHarnessStatusController } = await import('../src/agents/harness-status-controller')
type DevRuntimeService = import('../src/platform').DevRuntimeService
type DevUtilityContext = import('../src/utility-context').DevUtilityContext
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

function fakeRuntime() {
  const commands: DevCommand[] = []
  const runtime = {
    state: () => ({ status: 'ready' }),
    capabilitySnapshot: async () => {
      throw new Error('not used')
    },
    execute: async (command: DevCommand): Promise<DevReply> => {
      commands.push(command)
      const value =
        command.operation === 'dev.machine.list'
          ? {
              items: [
                {
                  name: `lab-${commands.length}`,
                  hostname: 'lab.example',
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
  return { runtime, commands }
}

test('re-reads after an action keep the pane mounted and its scroll position', async () => {
  const { runtime, commands } = fakeRuntime()
  const context = (): DevUtilityContext => ({
    view: 'dev',
    runtime,
    scope: SCOPE,
    projectId: 'project-1',
    runtimeSessionId: 'session-1',
    sessionGeneration: 1,
    revision: 1,
  })
  let fallbacks = 0
  const Fallback = () => {
    fallbacks += 1
    return <p>Loading</p>
  }
  let machines!: ReturnType<typeof createMachinesController>
  let harness!: ReturnType<typeof createHarnessStatusController>
  const Pane = () => {
    machines = createMachinesController(context)
    harness = createHarnessStatusController(context)
    return (
      <div class="dev-agents-pane">
        <p data-checked="">{String(harness.inventoryChecked())}</p>
        <p data-runs="">{harness.runs().length}</p>
        <ul>
          <For each={machines.machines()}>{(machine) => <li>{machine.name}</li>}</For>
        </ul>
      </div>
    )
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <Loading fallback={<Fallback />}>
        <Pane />
      </Loading>
    ),
    container
  )
  const reads = () => commands.filter((command) => command.operation === 'dev.machine.list').length
  const inventories = () =>
    commands.filter((command) => command.operation === 'dev.harness.inventory').length
  const listed = () => container.querySelector('.dev-agents-pane li')?.textContent
  await until(() => listed() !== undefined, 'the first machine list')
  const first = listed()
  expect(fallbacks).toBe(1)
  const pane = container.querySelector<HTMLElement>('.dev-agents-pane')!
  pane.scrollTop = 200
  expect(reads()).toBe(1)

  await machines.reconnect('lab')
  await until(() => reads() === 2 && listed() !== first, 'the machine list re-read')
  await harness.rescan()
  await until(() => inventories() === 2, 'the harness inventory re-read')
  // The boundary would show its fallback while the re-reads land, which is promise work alone.
  await promisesSettled()

  expect(reads()).toBe(2)
  expect(fallbacks).toBe(1)
  expect(container.querySelector('.dev-agents-pane')).toBe(pane)
  expect(pane.isConnected).toBe(true)
  expect(pane.scrollTop).toBe(200)
  expect(pane.querySelector('li')?.textContent).not.toBe(first)
  dispose()
})
