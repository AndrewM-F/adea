// Settings › Machines › Harnesses: an update's outcome is shown above the Harnesses title and its
// table, where it is seen, not under the list.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { WorkspaceConnectionsSnapshot } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { ConnectionsPane } = await import('../../src/connections-pane')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const settle = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const snapshot = {
  connections: {
    scope: {
      accountId: '00000000-0000-4000-8000-000000000001',
      workspaceId: '00000000-0000-4000-8000-00000000000a',
      runtimeNodeId: '00000000-0000-4000-8000-000000000003',
    },
    gitHosting: [],
    harnessAccounts: [],
    version: 0,
    availableHarnesses: [
      {
        harnessId: 'cursor',
        displayName: 'Cursor',
        accountHosts: [],
        version: '2026.10.1',
        latestVersion: '2026.11.2',
        update: { manager: 'self', command: 'cursor-agent update' },
      },
    ],
  },
  profiles: [],
  credentialRefs: [],
} as unknown as WorkspaceConnectionsSnapshot

const mount = (updateHarness: () => Promise<never>) => {
  const container = document.createElement('div')
  document.body.append(container)
  const service = {
    load: async () => snapshot,
    updateHarness,
  } as unknown as Parameters<typeof ConnectionsPane>[0]['service']
  dispose = render(() => <ConnectionsPane part="harnesses" service={service} />, container)
  return container
}

const precedes = (first: Element, second: Element) =>
  (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0

test('a failed update is announced above the Harnesses title and table', async () => {
  const container = mount(() => Promise.reject(new Error('npm exited with 1')))
  await settle()
  container.querySelector<HTMLButtonElement>('[data-harness-update="cursor"]')!.click()
  await settle()
  const alert = container.querySelector('[role="alert"]')
  expect(alert?.textContent).toContain('Cursor')
  const title = [...container.querySelectorAll('*')].find(
    (element) => element.children.length === 0 && element.textContent === 'Harnesses'
  )
  const table = container.querySelector('[data-slot="harness-accounts"]')
  expect(title).toBeDefined()
  expect(table).not.toBeNull()
  expect(precedes(alert!, title!)).toBe(true)
  expect(precedes(alert!, table!)).toBe(true)
})
