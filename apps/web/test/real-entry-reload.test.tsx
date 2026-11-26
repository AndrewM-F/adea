import { afterAll, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
GlobalRegistrator.register()
const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click'])
const { createSignal, flush } = await import('solid-js')
const { DevFirstRun } = await import('../src/components/dev-session-chat')
afterAll(() => GlobalRegistrator.unregister())

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}
const tick = () => Bun.sleep(0)
const activePicker = () =>
  [...document.querySelectorAll('[role="dialog"]')].find(
    (dialog) =>
      !dialog.hasAttribute('data-closed') &&
      dialog.textContent?.includes('Install a harness to start')
  )

const button = (label: string, parent: ParentNode = document) =>
  [...parent.querySelectorAll('button')].find(
    (item) => item.textContent?.trim() === label || item.getAttribute('aria-label') === label
  )

test.each([
  'project',
  'authorization',
  'workspace',
  'install-launch',
  'stale-project-launch',
  'stale-auth-launch',
] as const)('first-run picker respects a delayed %s refresh', async (change) => {
  const [count, setCount] = createSignal(1)
  const [temporary, setTemporary] = createSignal(true)
  const [workspace, setWorkspace] = createSignal(scope.workspaceId)
  const worktrees = Promise.withResolvers<void>()
  let hold = false
  let inventoryReads = 0
  let hasHarness = change.startsWith('stale-')
  let installs = 0
  let attaches = 0
  const created = Promise.withResolvers<{ runtimeSessionId: string }>()
  let createCalls = 0
  const model = {
    create: async () => {
      createCalls++
      return created.promise
    },
    attach: async (runtimeSessionId: string) => ({ runtimeSessionId }),
  }
  const runtime = {
    ready: Promise.resolve(),
    preferenceScope: () => scope,
    state: () => ({ status: 'ready' }),
    projection: async () => ({ projects: [{ id: 'project', repoIds: ['repo'] }] }),
    execute: async ({ operation }: { operation: string }) => {
      if (operation === 'dev.worktree.list') {
        if (hold) await worktrees.promise
        return {
          ok: true,
          value: {
            items: [
              {
                id: 'tree',
                projectId: 'project',
                repoId: 'repo',
                lifecycle: 'ready',
                archived: false,
              },
            ],
          },
        }
      }
      if (operation === 'dev.harness.inventory' || operation === 'dev.harness.inventoryRefresh') {
        inventoryReads += 1
        return { ok: true, value: { items: hasHarness ? [{}] : [] } }
      }
      if (operation === 'dev.harness.install') {
        installs++
        hasHarness = true
        return {
          ok: true,
          value: { scope, harnessId: 'pi', state: 'ready', observedAt: '2026-11-26T00:00:00Z' },
        }
      }
      throw Error(operation)
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  const stop = render(
    () => (
      <DevFirstRun
        client={{ getWorkspace: async () => ({ agents: [] }) } as never}
        runtime={runtime as never}
        modelHost={{ get: () => model } as never}
        workspaceId={workspace()}
        temporary={temporary()}
        fallback={<p data-fallback>Awaiting entry</p>}
        projectCount={count()}
        onSignIn={() => {}}
        onAddProject={() => {}}
        onAttached={() => {
          attaches++
        }}
      />
    ),
    host
  )
  const start = async () => {
    const input = host.querySelector('textarea')!
    input.value = 'Synthetic first message'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    flush()
    button('Start conversation', host)!.click()
    await tick()
    expect(createCalls).toBe(1)
  }
  try {
    await tick()
    if (change.startsWith('stale-')) {
      await start()
      hold = true
      if (change === 'stale-auth-launch') setTemporary(false)
      else setCount(2)
      flush()
      await tick()
      expect(host.querySelector('textarea')).toBeNull()
      created.resolve({ runtimeSessionId: 'synthetic-run' })
      await tick()
      expect(attaches).toBe(0)
      return
    }
    expect(activePicker()).toBeDefined()
    expect(inventoryReads).toBe(5)
    hold = true
    if (change === 'authorization') setTemporary(false)
    else if (change === 'workspace') setWorkspace('other-workspace')
    else setCount(2)
    flush()
    await tick()
    if (change === 'authorization' || change === 'workspace') {
      expect(activePicker()).toBeUndefined()
      expect(host.querySelector('[data-fallback]')).not.toBeNull()
      return
    }
    expect(inventoryReads).toBe(7)
    const retained = activePicker()
    expect(retained).toBeDefined()
    expect(retained!.querySelector('[role="status"]')?.textContent).toContain('Refreshing')
    expect(button('Install Pi', retained)).toBeUndefined()
    expect(host.querySelector('textarea')).toBeNull()
    const dismiss = button('Not now', retained)
    expect(dismiss).toBeDefined()
    dismiss!.click()
    await tick()
    expect(activePicker()).toBeUndefined()
    worktrees.resolve()
    await tick()
    expect(activePicker()).toBeUndefined()
    if (change === 'install-launch') {
      button('Choose a harness', host)!.click()
      await tick()
      const install = button('Install Pi', activePicker())
      expect(install).toBeDefined()
      install!.click()
      await tick()
      await tick()
      expect(installs).toBe(1)
      expect(activePicker()).toBeUndefined()
      await start()
      created.resolve({ runtimeSessionId: 'synthetic-run' })
      await tick()
      expect(attaches).toBe(1)
    }
  } finally {
    worktrees.resolve()
    created.resolve({ runtimeSessionId: 'synthetic-run' })
    stop()
    host.remove()
  }
})
