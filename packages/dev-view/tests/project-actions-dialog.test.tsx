// Project actions (adea#396): what the dialog says when the host refuses. The DOM is registered
// before Solid loads because its browser build decides what it is when imported.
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
const { ProjectActionsDialog } = await import('../src/project-actions/project-actions-dialog')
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

const refusal = 'The process did not answer.'
const refused = {
  ok: false,
  error: { code: 'invalid_state', retryable: false, message: refusal },
}

/** One approved action with a run going, on a host that refuses to stop it. */
function open(cancel: () => Promise<unknown>, others: readonly unknown[] = []) {
  const host = {
    execute: async (command: { operation: string }) => {
      switch (command.operation) {
        case 'dev.action.list':
          return {
            ok: true,
            value: {
              manifest: { state: 'valid', digest: 'd' },
              overrides: { defaultActionIds: [], disabledActionIds: [], worktreeSetup: 'off' },
              actions: [
                {
                  id: 'dev',
                  label: 'Dev server',
                  kind: 'dev',
                  argv: ['bun', 'dev'],
                  envKeys: [],
                  digest: 'a',
                  approval: 'approved',
                  isDefault: true,
                  disabled: false,
                },
                ...others,
              ],
            },
          }
        case 'dev.action.runs':
          return {
            ok: true,
            value: [
              { id: 'run-1', actionId: 'dev', label: 'Dev server', state: 'running', log: '' },
            ],
          }
        default:
          return cancel()
      }
    },
  }
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(
    () => (
      <ProjectActionsDialog
        runtime={host as never}
        scope={scope}
        target={{ worktreeId: 'w', generation: 1 }}
        label="Legacy"
        onClose={() => undefined}
      />
    ),
    container
  )
  return () => {
    dispose()
    container.remove()
  }
}

const stop = () =>
  [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Stop')!

describe('Project actions (adea#396)', () => {
  test('opens on the action it shows, with its command shown as finished', async () => {
    const prep = { id: 'prep', label: 'Prep', kind: 'setup', argv: ['make'], envKeys: [] }
    const close = open(async () => refused, [{ ...prep, digest: 'b', approval: 'required' }])
    try {
      await settle()
      const highlighted = document.querySelector('[cmdk-item][data-selected="true"]')
      expect(highlighted?.textContent).toContain('Dev server')
      const detail = document.querySelector('[data-dev-project-action-detail]')
      expect(detail?.getAttribute('aria-label')).toBe('Dev server')
      expect(detail?.textContent).not.toContain('Generating')
    } finally {
      close()
    }
  })

  test('the same refusal twice is said twice', async () => {
    const close = open(async () => refused)
    try {
      await settle()
      toasts.length = 0
      stop().click()
      await settle()
      stop().click()
      await settle()
      const said = `Dev server could not be stopped: ${refusal}`
      expect(toasts).toEqual([said, said])
    } finally {
      close()
    }
  })

  test('a refusal after the dialog was closed is still said', async () => {
    const answer = Promise.withResolvers<unknown>()
    const close = open(() => answer.promise)
    await settle()
    toasts.length = 0
    stop().click()
    await settle()
    close()
    answer.resolve(refused)
    await settle()
    expect(toasts).toEqual([`Dev server could not be stopped: ${refusal}`])
  })

  test("an action's command does not read as still being written", async () => {
    const close = open(async () => refused)
    try {
      await settle()
      const detail = document.querySelector('[data-dev-project-action-detail]')!
      expect(detail.textContent).toContain('bun dev')
      expect(detail.textContent).not.toContain('Generating')
    } finally {
      close()
    }
  })
})
