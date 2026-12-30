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
const { advanceInSteps, countIntervals, trackVisibilityListeners } =
  await import('./timer-wake-count')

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
function open(
  cancel: () => Promise<unknown>,
  others: readonly unknown[] = [],
  onRuns?: () => void
) {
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
          onRuns?.()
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

/** Makes the document hidden (or visible again) and tells the listeners so. */
function setPageHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

function clearPageHidden() {
  delete (document as { hidden?: unknown }).hidden
  delete (document as { visibilityState?: unknown }).visibilityState
}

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

  test('a running action is polled every second while the dialog is attended', async () => {
    const intervals = countIntervals()
    let reads = 0
    const close = open(
      async () => refused,
      [],
      () => {
        reads += 1
      }
    )
    try {
      await settle()
      const before = reads
      intervals.resetWakes()
      await advanceInSteps(60_000)
      expect(intervals.wakesFor(1_000)).toBe(60)
      expect(reads - before).toBe(60)
    } finally {
      close()
      intervals.restore()
    }
  })

  test('a hidden dialog keeps no timer and reads nothing, then catches up when shown', async () => {
    const intervals = countIntervals()
    let reads = 0
    const close = open(
      async () => refused,
      [],
      () => {
        reads += 1
      }
    )
    try {
      await settle()
      const beforeHidden = reads
      setPageHidden(true)
      await settle()
      expect(intervals.liveFor(1_000)).toBe(0)
      intervals.resetWakes()
      await advanceInSteps(60_000)
      expect(intervals.wakesFor(1_000)).toBe(0)
      expect(reads).toBe(beforeHidden)

      setPageHidden(false)
      await settle()
      expect(reads).toBe(beforeHidden + 1)
      expect(intervals.liveFor(1_000)).toBe(1)
      await advanceInSteps(2_000)
      expect(reads).toBe(beforeHidden + 3)
    } finally {
      clearPageHidden()
      close()
      intervals.restore()
    }
  })

  test('a visible dialog keeps polling while someone watches without input', async () => {
    const intervals = countIntervals()
    let reads = 0
    const close = open(
      async () => refused,
      [],
      () => {
        reads += 1
      }
    )
    try {
      await settle()
      const before = reads
      intervals.resetWakes()
      // Ten minutes without input is still a visible, passively watched live run.
      jest.setSystemTime(Date.UTC(9999, 0, 1))
      await advanceInSteps(60_000)
      expect(intervals.wakesFor(1_000)).toBe(60)
      expect(reads - before).toBe(60)
    } finally {
      close()
      intervals.restore()
    }
  })

  test('unmounting the dialog clears its poll timer and visibility listeners', async () => {
    const intervals = countIntervals()
    const listeners = trackVisibilityListeners()
    let reads = 0
    const close = open(
      async () => refused,
      [],
      () => {
        reads += 1
      }
    )
    let closed = false
    try {
      await settle()
      expect(intervals.liveFor(1_000)).toBe(1)
      expect(listeners.active()).toBeGreaterThan(0)
      const beforeClose = reads
      close()
      closed = true
      expect(intervals.liveFor(1_000)).toBe(0)
      expect(listeners.active()).toBe(0)
      intervals.resetWakes()
      await advanceInSteps(60_000)
      expect(intervals.wakesFor(1_000)).toBe(0)
      expect(reads).toBe(beforeClose)
    } finally {
      if (!closed) close()
      intervals.restore()
      listeners.restore()
    }
  })
})
