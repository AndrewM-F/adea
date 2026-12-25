// New task folder (adea#401): a `master` repository's row starts from `master`, and a Preview the
// host refuses says why in a toast every time, not only the first. The DOM is registered before
// Solid loads because its browser build decides what it is when imported.
import { afterAll, afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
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
const { TaskFoldersDialog } = await import('../src/task-folders/task-folders-dialog')
const { pause } = await import('./until')

// Timers run on a fake clock that `pause` moves, so nothing here waits in real time.
beforeEach(() => {
  jest.useFakeTimers()
})
afterEach(() => {
  jest.useRealTimers()
})

afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const settle = () => pause(20)

const scope = {
  accountId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  runtimeNodeId: '00000000-0000-4000-8000-000000000003',
}

const refusal = 'legacy has no branch or commit main. Its default branch is master.'

function runtime() {
  const plans: unknown[] = []
  return {
    plans,
    execute: async (command: { operation: string; body: unknown }) => {
      switch (command.operation) {
        case 'dev.taskFolder.list':
          return { ok: true, value: { items: [] } }
        case 'dev.repo.list':
          return {
            ok: true,
            value: {
              items: [
                {
                  id: 'r1',
                  scope,
                  kind: 'git',
                  lifecycle: 'ready',
                  canonicalRoot: '/code/legacy',
                  defaultRef: 'refs/heads/master',
                  projectIds: ['p'],
                  version: 1,
                },
              ],
            },
          }
        case 'dev.taskFolder.plan':
          plans.push(command.body)
          return {
            ok: false,
            error: { code: 'base_not_found', retryable: false, message: refusal },
          }
        default:
          return { ok: false, error: { code: 'invalid_state', retryable: false, message: 'no' } }
      }
    },
  }
}

const buttonNamed = (name: string) =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === name)

describe('New task folder (adea#401)', () => {
  test('a master repository starts from master, and each refused Preview toasts why', async () => {
    const host = runtime()
    const container = document.createElement('div')
    document.body.append(container)
    const dispose = render(
      () => (
        <TaskFoldersDialog
          runtime={host as never}
          scope={scope}
          projectId="p"
          projectName="Legacy"
          onClose={() => undefined}
        />
      ),
      container
    )
    try {
      await settle()
      buttonNamed('New task folder')!.click()
      await settle()
      const base = document.querySelector<HTMLInputElement>(
        'input[aria-label="legacy base branch"]'
      )
      expect(base?.value).toBe('master')

      const name = document.querySelector<HTMLInputElement>('#dev-task-folder-name')!
      name.value = 'Shared toolbar'
      name.dispatchEvent(new Event('input', { bubbles: true }))
      // Pretend the person typed the wrong base, as the old default did.
      base!.value = 'main'
      base!.dispatchEvent(new Event('input', { bubbles: true }))
      await settle()

      toasts.length = 0
      buttonNamed('Preview')!.click()
      await settle()
      buttonNamed('Preview')!.click()
      await settle()
      expect(host.plans).toHaveLength(2)
      // The same refusal twice is two toasts: a second Preview never looks like it did nothing.
      expect(toasts).toEqual([refusal, refusal])
      // Never an inline alert in the dialog.
      expect(document.querySelector('[role="alert"]')).toBeNull()
    } finally {
      dispose()
      container.remove()
    }
  })
})
