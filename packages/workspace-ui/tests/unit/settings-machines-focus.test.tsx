// Settings › Machines by keyboard: a form that replaces its button takes focus and gives it back,
// and a row's buttons say which row they act on.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, ApiRuntimeNode } from '@adea-ai/api-client'

import type { WorkspaceMemoryService } from '../../src/platform'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentHqQueryProvider } = await import('@adea-ai/data')
const { default: MemoryPane } = await import('../../src/memory-pane')
const { ProviderAccountsPane } = await import('../../src/provider-accounts-pane')
const { default: RuntimeNodesPane } = await import('../../src/runtime-nodes-pane')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const mount = (view: Parameters<typeof render>[0]) => {
  const host = document.createElement('div')
  document.body.append(host)
  mounted.push(render(view, host))
  return host
}
const named = (name: string) =>
  [...document.querySelectorAll<HTMLElement>('button, input, textarea')].find(
    (control) => (control.getAttribute('aria-label') ?? control.textContent?.trim()) === name
  )
/** Presses the named button as the keyboard does: focused first. */
const press = async (name: string) => {
  await until(() => Boolean(named(name)), name)
  named(name)!.focus()
  named(name)!.click()
}
const focusOn = (name: string) =>
  until(
    () => named(name) !== undefined && document.activeElement === named(name),
    `focus on ${name}`
  )

test('Add account and Remove hand focus on and back', async () => {
  const account = {
    id: 'p1',
    family: 'claude-code',
    label: 'Work',
    createdAt: '2026-12-15T10:00:00Z',
    signedIn: true,
    identity: 'verified',
    activeRuns: 0,
  } as const
  mount(() => (
    <ProviderAccountsPane
      service={{
        list: async () => ({ families: ['claude-code'], profiles: [account] }),
        add: async () => [account],
        signIn: async () => [account],
        remove: async () => [],
      }}
    />
  ))
  await press('Add account')
  await focusOn('Account name')
  await press('Cancel')
  await focusOn('Add account')
  expect(named('Sign in again: Work')).toBeDefined()
  await press('Remove Work')
  await focusOn('Remove Work and sign out')
  await press('Cancel')
  await focusOn('Remove Work')
  await press('Remove Work')
  await focusOn('Remove Work and sign out')
  await press('Remove Work and sign out')
  await focusOn('Add account')
})

test('a memory note names its buttons, and editing or deleting it keeps focus on the page', async () => {
  let entries = ['Use bun', 'Ship on Friday'].map((text, index) => ({
    id: `n${index}`,
    workspaceId: 'w1',
    text,
    status: 'active',
    source: 'user',
    origin: { kind: 'user' },
    revision: 1,
    createdAt: '2026-12-15T10:00:00Z',
    updatedAt: '2026-12-15T10:00:00Z',
  }))
  const service = {
    list: async () => ({ injectionEnabled: true, entries, unreadable: 0 }),
    remove: async ({ entryId }: { entryId: string }) => {
      entries = entries.filter((entry) => entry.id !== entryId)
    },
  } as unknown as WorkspaceMemoryService
  mount(() => <MemoryPane service={service} workspaceId="w1" />)
  await press('Edit note: Use bun')
  await until(
    () => document.activeElement === document.querySelector('[name="memory-note-edit"]'),
    'the edit field'
  )
  await press('Cancel')
  await focusOn('Edit note: Use bun')
  await press('Delete note: Use bun')
  await until(
    () => document.activeElement === document.querySelector('[name="memory-note"]'),
    'the note field'
  )
})

test('renaming or revoking a paired machine keeps focus in its row, and rows survive a refresh', async () => {
  const NOW = new Date().toISOString()
  const node = {
    id: 'studio',
    workspaceId: 'w1',
    displayName: 'studio',
    platform: 'darwin-arm64',
    softwareVersion: '0.171.0',
    pairingState: 'paired',
    status: 'online',
    controlPlaneRuntimeNodeRefId: null,
    lastProofAt: NOW,
    lastSeenAt: NOW,
    machineKey: 'host:studio',
  } as unknown as ApiRuntimeNode
  let answer: (() => void) | undefined
  let reads = 0
  const client = {
    listRuntimeNodes: async () => {
      reads += 1
      if (reads > 1) await new Promise<void>((resolve) => (answer = resolve))
      return { nodes: [node] }
    },
  } as unknown as AgentHqApiClient
  const host = mount(() => (
    <AgentHqQueryProvider>
      <RuntimeNodesPane
        client={client}
        workspaceId="w1"
        frame={(parts) => (
          <>
            {parts.action}
            {parts.others}
          </>
        )}
      />
    </AgentHqQueryProvider>
  ))
  await press('Rename studio')
  await focusOn('New name for studio')
  await press('Cancel')
  await focusOn('Rename studio')
  await press('Revoke studio')
  await until(
    () => document.activeElement?.getAttribute('data-machine-action') === 'confirm-revoke',
    'the confirmation'
  )
  await press('Cancel')
  await focusOn('Revoke studio')
  // The list holds machines only, never the loading or error notices beside them.
  const list = host.querySelector('[aria-label="Machines on your account"]')!
  expect(list.tagName).toBe('UL')
  expect([...list.children].every((child) => child.tagName === 'LI')).toBe(true)
  await press('Refresh')
  await until(() => answer !== undefined, 'the second read')
  expect(document.activeElement).toBe(named('Refresh')!)
  expect(named('Rename studio')).toBeDefined()
  answer!()
})
