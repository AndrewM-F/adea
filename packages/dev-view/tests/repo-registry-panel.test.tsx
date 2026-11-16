// The registry panel's project archive list asks before it flips a project's navigation
// lifecycle. Restoring an archived project asked "Archive this project?" over an Unarchive
// button. A refused repository command said "The view reloaded — try again" without reloading,
// so every retry bound the same stale version and was refused again. The DOM is registered before the components load because Solid's browser build decides
// what it is when imported.
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster.
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module('@adea-ai/ui/components/ui/toast', () => ({
  toast: { error: shown, warning: shown, info: shown, success: shown, dismiss: () => undefined },
}))

const { render } = await import('solid-js/web')
const { RepoRegistryPanel } = await import('../src/sidebar/repo-registry-panel')

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

async function execute(command: DevCommand): Promise<DevReply> {
  const items =
    command.operation === 'dev.project.list'
      ? [
          {
            id: '00000000-0000-4000-8000-000000000020',
            scope: SCOPE,
            repoIds: [],
            lifecycle: 'archived',
            version: 2,
          },
        ]
      : []
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: true,
    value: { items },
  } as DevReply
}

describe('Repository registry panel', () => {
  test('restoring an archived project asks to unarchive it', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => <RepoRegistryPanel scope={SCOPE} execute={execute} announce={() => undefined} />,
      container
    )
    ;(container.querySelector('button') as HTMLElement).click()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    const unarchive = [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Unarchive'
    )
    expect(unarchive).toBeDefined()
    unarchive?.click()
    await settle()
    const confirm = container.querySelector('[role="alert"]')
    expect(confirm?.textContent).toContain('Unarchive this project?')
    expect(confirm?.textContent).not.toContain('Archive this project?')
    dispose()
  })

  test('a stale repository refusal reloads, so the retry binds the new version', async () => {
    const repoId = '00000000-0000-4000-8000-000000000030'
    let version = 1
    const refreshes: number[] = []
    const executeMovingRepo = async (command: DevCommand): Promise<DevReply> => {
      const base = {
        schemaVersion: 1 as const,
        operation: command.operation,
        requestId: command.requestId,
      }
      const repo = {
        id: repoId,
        scope: SCOPE,
        kind: 'git',
        lifecycle: 'ready',
        canonicalRoot: '/Users/dev/work/adea',
        projectIds: [],
        version,
      }
      if (command.operation === 'dev.repo.refresh') {
        const expected = (command.body as { expectedVersion: number }).expectedVersion
        refreshes.push(expected)
        if (expected !== version)
          return {
            ...base,
            ok: false,
            error: { code: 'stale_version', retryable: false, message: 'stale' },
          } as DevReply
        return { ...base, ok: true, value: repo } as DevReply
      }
      const items = command.operation === 'dev.repo.list' ? [repo] : []
      return { ...base, ok: true, value: { items } } as DevReply
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <RepoRegistryPanel scope={SCOPE} execute={executeMovingRepo} announce={() => undefined} />
      ),
      container
    )
    ;(container.querySelector('button') as HTMLElement).click()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    // Someone else moved the repository on after the panel read it.
    version = 2
    const clickRefresh = () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Refresh')
        ?.click()
    clickRefresh()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(toasts.join('\n')).toContain('the repository moved on')
    clickRefresh()
    for (let tick = 0; tick < 5; tick += 1) await settle()
    expect(refreshes).toEqual([1, 2])
    dispose()
  })
})
