// Settings › Sync › Folders (adea#317): each pair shows its folders, a state word (never a count),
// its mode with Off, and Sync now; folders another machine syncs here can be turned off here; and
// adding a pair offers only machines this computer fully controls. The DOM is registered before
// Solid loads because its browser build decides what it is when imported.
import { afterAll, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, FolderSyncPair, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    error: (title: string) => toasts.push(title),
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { Loading } = await import('solid-js')
const { FolderSyncPanel, folderSyncIssueText, folderSyncStateLabel, folderName } =
  await import('../src/machines')
const { createFolderSyncClient } = await import('../src/machines/folder-sync')
type DevRuntimeService = import('../src/platform').DevRuntimeService

afterAll(async () => {
  mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const AT = '2026-12-14T23:30:00.000Z'
const PROJECT = '00000000-0000-4000-8000-000000000010'
const REMOTE_PROJECT = '00000000-0000-4000-8000-000000000020'

const settle = async () => {
  for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

const reply = (command: DevCommand, value: unknown): DevReply =>
  ({
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value,
  }) as DevReply

const ours: FolderSyncPair = {
  pairId: '00000000-0000-4000-8000-0000000000a1',
  role: 'this',
  mode: 'git',
  projectId: PROJECT,
  path: '/Users/amf/Developer/adea',
  machineId: 'desk',
  machineName: 'Desktop',
  remoteProjectId: REMOTE_PROJECT,
  remotePath: '/home/amf/Projects/adea',
  state: 'needs_you',
  createdAt: AT,
  issues: [{ kind: 'both_changed', path: 'notes.md', copy: 'notes (conflict Desktop).md', at: AT }],
}
const theirs: FolderSyncPair = {
  pairId: '00000000-0000-4000-8000-0000000000b1',
  role: 'peer',
  mode: 'files',
  projectId: PROJECT,
  path: '/Users/amf/Developer/site',
  machineId: 'key:laptop',
  machineName: 'Laptop',
  state: 'synced',
  createdAt: AT,
  issues: [],
}

function runtime() {
  const calls: Array<{ operation: string; body: unknown }> = []
  let pairs: FolderSyncPair[] = [ours, theirs]
  const service: DevRuntimeService = {
    state: () => ({ status: 'ready' }) as ReturnType<DevRuntimeService['state']>,
    preferenceScope: () => SCOPE,
    capabilitySnapshot: async () => {
      throw new Error('unused')
    },
    execute: async (command) => {
      calls.push({ operation: command.operation, body: command.body })
      const body = command.body as Record<string, unknown>
      switch (command.operation) {
        case 'dev.sync.list':
          return reply(command, { items: pairs, observedAt: AT })
        case 'dev.sync.set':
          if (body.mode === 'off') {
            const gone = pairs.find((pair) => pair.pairId === body.pairId)!
            pairs = pairs.filter((pair) => pair.pairId !== body.pairId)
            return reply(command, { ...gone, state: 'stopped' })
          }
          if (body.pairId) {
            pairs = pairs.map((pair) =>
              pair.pairId === body.pairId ? { ...pair, mode: body.mode as 'git' } : pair
            )
            return reply(command, pairs[0])
          }
          return reply(command, { ...ours, pairId: '00000000-0000-4000-8000-0000000000c1' })
        case 'dev.sync.now':
          pairs = pairs.map((pair) =>
            pair.pairId === body.pairId ? { ...pair, state: 'synced', issues: [] } : pair
          )
          return reply(command, pairs[0])
        case 'dev.project.list':
          return reply(command, {
            items: [
              {
                id: PROJECT,
                lifecycle: 'ready',
                repos: [{ canonicalRoot: '/Users/amf/Developer/adea' }],
              },
            ],
          })
        case 'dev.peer.list':
          return reply(command, {
            items: [
              {
                machineId: 'desk',
                name: 'desk',
                via: 'direct',
                state: 'reachable',
                grant: 'live',
                access: 'full',
                nickname: 'Desktop',
              },
              {
                machineId: 'viewer',
                name: 'viewer',
                via: 'direct',
                state: 'reachable',
                grant: 'live',
                access: 'view',
              },
              {
                machineId: 'gone',
                name: 'gone',
                via: 'direct',
                state: 'revoked',
                grant: 'revoked',
              },
            ],
          })
        case 'dev.peer.projects':
          return reply(command, {
            items: [
              {
                id: REMOTE_PROJECT,
                lifecycle: 'ready',
                repos: [{ canonicalRoot: '/home/amf/Projects/adea' }],
              },
            ],
          })
      }
      throw new Error(`unexpected ${command.operation}`)
    },
  }
  return { service, calls }
}

function mount(service: DevRuntimeService) {
  const host = document.createElement('div')
  document.body.append(host)
  const dispose = render(
    () => (
      <Loading fallback={null}>
        <FolderSyncPanel runtime={service} />
      </Loading>
    ),
    host
  )
  return { host, dispose }
}

test('words, never counts', () => {
  expect(folderSyncStateLabel('needs_you')).toBe('Needs you')
  expect(folderSyncStateLabel('synced')).toBe('Up to date')
  expect(folderName('C:\\work\\adea')).toBe('adea')
  expect(folderSyncIssueText({ kind: 'kept_stash', side: 'peer', at: AT }, 'Desktop')).toBe(
    'On Desktop: work in progress kept in git stash.'
  )
})

test('lists each pair with its state, mode and issues, and changes them', async () => {
  const { service, calls } = runtime()
  const { host, dispose } = mount(service)
  await settle()
  const row = host.querySelector('[data-slot="folder-sync-pair"]')!
  expect(row.textContent).toContain('adea')
  expect(row.textContent).toContain('Desktop · adea')
  expect(row.querySelector('[data-slot="folder-sync-state"]')!.textContent).toBe('Needs you')
  expect(row.textContent).toContain('notes.md: edited on both. Both copies kept.')
  expect(row.textContent).not.toMatch(/\b1 conflict/)
  const incoming = host.querySelector('[data-slot="folder-sync-incoming"]')!
  expect(incoming.textContent).toContain('From Laptop')

  ;(
    row.querySelector('button[aria-label^="Sync "][aria-label$=" now"]') as HTMLButtonElement
  ).click()
  await settle()
  expect(calls.some((call) => call.operation === 'dev.sync.now')).toBe(true)
  expect(host.querySelector('[data-slot="folder-sync-state"]')!.textContent).toBe('Up to date')

  const files = [...row.querySelectorAll('button')].find(
    (button) => button.textContent === 'Files'
  )!
  files.click()
  await settle()
  expect(calls.find((call) => call.operation === 'dev.sync.set')?.body).toEqual({
    pairId: ours.pairId,
    mode: 'files',
  })

  // Off on a folder another machine syncs here ends it here.
  ;(incoming.querySelector('[role="switch"], input[type="checkbox"]') as HTMLElement).click()
  await settle()
  expect(calls.filter((call) => call.operation === 'dev.sync.set').at(-1)?.body).toEqual({
    pairId: theirs.pairId,
    mode: 'off',
  })
  expect(host.querySelector('[data-slot="folder-sync-incoming"]')).toBeNull()
  dispose()
  host.remove()
})

test('adding a pair offers only machines this computer fully controls', async () => {
  const { service, calls } = runtime()
  const { host, dispose } = mount(service)
  await settle()
  const add = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Add')!
  add.focus()
  add.click()
  await settle()
  await new Promise((resolve) => requestAnimationFrame(resolve))
  const form = host.querySelector('[data-slot="folder-sync-add"]')!
  // Add is gone; the form's first field has its focus.
  expect(document.activeElement).toBe(form.querySelector('select'))
  const machines = [...form.querySelectorAll('select')][1]!
  expect([...machines.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    'Desktop',
  ])
  const sync = [...form.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Sync')
  )!
  sync.click()
  await settle()
  expect(calls.filter((call) => call.operation === 'dev.sync.set').at(-1)?.body).toEqual({
    projectId: PROJECT,
    machineId: 'desk',
    remoteProjectId: REMOTE_PROJECT,
    mode: 'git',
  })
  dispose()
  host.remove()
})

test('a machine whose projects could not be read says so', async () => {
  const { service } = runtime()
  const failing: DevRuntimeService = {
    ...service,
    execute: async (command) =>
      command.operation === 'dev.peer.projects'
        ? ({
            schemaVersion: 1,
            operation: command.operation,
            requestId: command.requestId,
            ok: false,
            error: { code: 'unavailable', retryable: true, message: 'Desktop is offline.' },
          } as DevReply)
        : service.execute(command),
  }
  const { host, dispose } = mount(failing)
  await settle()
  ;[...host.querySelectorAll('button')].find((button) => button.textContent === 'Add')!.click()
  await settle()
  expect(toasts).toContain('Desktop is offline.')
  dispose()
  host.remove()
})

test('a refusal from the host reads as a sentence', async () => {
  const { service } = runtime()
  const client = createFolderSyncClient({
    ...service,
    execute: async (command) =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: false,
        error: {
          code: 'remote_unavailable',
          retryable: false,
          message: 'update ADEA on that machine to sync folders',
        },
      }) as DevReply,
  })
  await expect(client.syncNow(ours.pairId)).rejects.toThrow(
    'Update ADEA on that machine to sync folders.'
  )
})

test('a runtime that cannot list pairs shows no Folders section', async () => {
  const { service } = runtime()
  const failing: DevRuntimeService = {
    ...service,
    execute: async (command) =>
      ({
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: false,
        error: { code: 'unsupported_capability', retryable: false, message: 'no' },
      }) as DevReply,
  }
  const { host, dispose } = mount(failing)
  await settle()
  expect(host.querySelector('[data-slot="folder-sync"]')).toBeNull()
  dispose()
  host.remove()
})
