// Settings › Machines › Harnesses: an update's outcome is a toast, so the Harnesses title and its
// table keep their place.
import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { WorkspaceConnectionsSnapshot } from '../../src/platform'

GlobalRegistrator.register()

const { recordedToasts, clearRecordedToasts } = await import('./toast-recorder')
const { render } = await import('@solidjs/web')
const { ConnectionsPane } = await import('../../src/connections-pane')

let dispose: (() => void) | undefined
beforeEach(() => clearRecordedToasts())
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  clearRecordedToasts()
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

test('a failed update is a toast, and nothing is added above the Harnesses title and table', async () => {
  const container = mount(() => Promise.reject(new Error('npm exited with 1')))
  await settle()
  container.querySelector<HTMLButtonElement>('[data-harness-update="cursor"]')!.click()
  await settle()
  const failure = recordedToasts.find((entry) => entry.tone === 'error')
  expect(failure?.title).toContain('Cursor')
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(container.querySelector('[data-slot="harness-accounts"]')).not.toBeNull()
})

test('an update that lands leaves focus in its row, and a new reading leaves focus alone', async () => {
  let version = '2026.10.1'
  const service = {
    load: async () => ({
      ...snapshot,
      connections: {
        ...snapshot.connections,
        availableHarnesses: snapshot.connections.availableHarnesses.map((entry) => ({
          ...entry,
          version,
        })),
      },
    }),
    updateHarness: async () => {
      version = '2026.11.2'
    },
  } as unknown as Parameters<typeof ConnectionsPane>[0]['service']
  const container = document.createElement('div')
  document.body.append(container)
  dispose = render(() => <ConnectionsPane part="harnesses" service={service} />, container)
  await settle()
  const handle = container.querySelector<HTMLElement>('[data-harness-handle="cursor"]')!
  const update = container.querySelector<HTMLElement>('[data-harness-update="cursor"]')!
  update.focus()
  update.click()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  expect(container.querySelector('[data-harness-update="cursor"]')).toBeNull()
  // The same row, not a new one drawn over it.
  expect(container.querySelector('[data-harness-handle="cursor"]')).toBe(handle)
  expect(document.activeElement).toBe(handle)
})

const failed = async (harnessId: string) => ({ harnessId, state: 'failed' })

test('a failed install from a row is one toast', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const service = {
    load: async () => snapshot,
    installHarness: { install: failed, status: failed },
  } as unknown as Parameters<typeof ConnectionsPane>[0]['service']
  dispose = render(() => <ConnectionsPane part="harnesses" service={service} />, container)
  await settle()
  container.querySelector<HTMLButtonElement>('[aria-label="Install Codex"]')!.click()
  await settle()
  expect(
    recordedToasts.filter((entry) => entry.tone === 'error').map((entry) => entry.title)
  ).toEqual(['Codex could not be installed. Try again.'])
})

const answer = (harnessId: string, state: string) => ({ harnessId, state, observedAt: 'now' })

test('an install still running when the page opens again reads as installing', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const service = {
    load: async () => snapshot,
    installHarness: {
      install: async (id: string) => answer(id, 'installing'),
      status: async (id: string) => answer(id, id === 'codex' ? 'installing' : 'absent'),
    },
  } as unknown as Parameters<typeof ConnectionsPane>[0]['service']
  dispose = render(() => <ConnectionsPane part="harnesses" service={service} />, container)
  await settle()
  const install = (name: string) =>
    container.querySelector<HTMLButtonElement>(`[aria-label="Install ${name}"]`)!
  expect(install('Codex').disabled).toBe(true)
  expect(install('Pi').disabled).toBe(false)
})
