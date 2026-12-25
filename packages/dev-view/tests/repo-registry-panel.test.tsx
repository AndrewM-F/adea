// The registry panel's project archive list asks before it flips a project's navigation
// lifecycle. Restoring an archived project asked "Archive this project?" over an Unarchive
// button. A refused repository command said "The view reloaded — try again" without reloading,
// so every retry bound the same stale version and was refused again. The DOM is registered before the components load because Solid's browser build decides
// what it is when imported.
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { DevCommand, DevReply, Scope } from '@adea-ai/types/dev-runtime'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. Bun's module mocks last
// for the whole `bun test` process, so the mock keeps every real export and method a later file in
// the lane may call, and the real module goes back once this file is done. The exports are copied
// before the mock goes in, because mocking patches the live module namespace in place.
const TOAST_MODULE = '@adea-ai/ui/components/ui/toast'
const realToastModule = { ...(await import('@adea-ai/ui/components/ui/toast')) }
const toasts: string[] = []
let toastId = 0
const shown = (title: string) => {
  toasts.push(title)
  return ++toastId
}
mock.module(TOAST_MODULE, () => ({
  ...realToastModule,
  toast: {
    ...realToastModule.toast,
    show: (options: { title: string }) => shown(options.title),
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { RepoRegistryPanel } = await import('../src/sidebar/repo-registry-panel')
const { promisesSettled, until } = await import('./until')

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const SCOPE: Scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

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
    const findUnarchive = () =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Unarchive')
    await until(() => findUnarchive() !== undefined, 'the archived project')
    findUnarchive()!.click()
    const confirmation = '[role="group"][aria-label^="Confirm unarchiving "]'
    await until(() => container.querySelector(confirmation) !== null, 'the named confirmation')
    const confirm = container.querySelector(confirmation)
    expect(confirm?.textContent).toContain('Unarchive this project?')
    expect(confirm?.textContent).not.toContain('Archive this project?')
    dispose()
  })

  test('the settings of one project show nothing of another', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <RepoRegistryPanel
          scope={SCOPE}
          execute={execute}
          announce={() => undefined}
          projectId="00000000-0000-4000-8000-000000000021"
        />
      ),
      container
    )
    ;(container.querySelector('button') as HTMLElement).click()
    await until(() => container.textContent!.includes('No repository'), 'the empty list')
    expect(container.querySelector('[data-project-id]')).toBeNull()
    dispose()
  })

  test('a stale repository refusal reloads, so the retry binds the new version', async () => {
    const repoId = '00000000-0000-4000-8000-000000000030'
    let version = 1
    let lists = 0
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
      if (command.operation === 'dev.repo.list') lists += 1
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
    const refresh = () =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === 'Refresh')
    await until(() => refresh() !== undefined, 'the repository row')
    // Someone else moved the repository on after the panel read it.
    version = 2
    const listsBefore = lists
    refresh()!.click()
    await until(
      () => toasts.join('\n').includes('the repository moved on') && lists > listsBefore,
      'the refusal and the reload'
    )
    // The reload lands through promises alone.
    await promisesSettled()
    refresh()!.click()
    await until(() => refreshes.length === 2, 'the retry')
    expect(refreshes).toEqual([1, 2])
    dispose()
  })

  test('the keyboard stays in the row through a question and a reload', async () => {
    const repoId = '00000000-0000-4000-8000-000000000030'
    const repo = {
      id: repoId,
      scope: SCOPE,
      kind: 'git',
      lifecycle: 'ready',
      canonicalRoot: '/code/one',
      projectIds: [],
      version: 1,
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <RepoRegistryPanel
          scope={SCOPE}
          execute={async (command) => {
            const listed = command.operation === 'dev.repo.list' ? [repo] : []
            return {
              schemaVersion: 1,
              operation: command.operation,
              requestId: command.requestId,
              ok: true,
              value: command.operation === 'dev.repo.refresh' ? repo : { items: listed },
            } as DevReply
          }}
          announce={() => undefined}
        />
      ),
      container
    )
    ;(container.querySelector('button') as HTMLElement).click()
    const named = (name: string) =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === name)
    const press = async (name: string) => {
      await until(() => named(name) !== undefined && !named(name)!.disabled, name)
      named(name)!.focus()
      named(name)!.click()
    }
    const holds = (name: string) => () =>
      named(name) !== undefined && document.activeElement === named(name)
    await press('Remove…')
    await until(holds('Keep'), 'Keep to have focus')
    await press('Keep')
    await until(holds('Remove…'), 'Remove… to have focus')
    const before = named('Refresh')
    await press('Refresh')
    await until(() => named('Refresh') !== before, 'the row to be read again')
    await until(holds('Refresh'), 'Refresh to have focus')
    dispose()
    container.remove()
  })
})
