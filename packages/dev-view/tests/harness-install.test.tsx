// One-click harness install: the controller follows an install until it settles, and the picker
// shows Claude Code, Codex and Pi up front with the rest behind Discover more. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

// Outcomes are toasts; record their titles instead of mounting a toaster. The mock keeps every
// real export, and the real module goes back once this file is done.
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

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click'])
const { createRoot, flush: flushSync } = await import('solid-js')
const { createHarnessInstallController, installFailureText } =
  await import('../src/harness-install')
const { HarnessInstallDialog, HarnessInstallPicker } = await import('../src/harness-install-picker')

afterAll(() => {
  mock.module(TOAST_MODULE, () => realToastModule)
  return GlobalRegistrator.unregister()
})

const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
const status = (harnessId: string, state: string, extra = {}) =>
  ({ scope, harnessId, state, observedAt: '2026-11-18T00:00:00Z', ...extra }) as never
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('harness install controller', () => {
  test('follows an install until discovery reports it ready, then tells the owner', async () => {
    const asked: string[] = []
    const replies = [status('pi', 'installing'), status('pi', 'ready', { installationId: 'x' })]
    const ready: string[] = []
    // The controller is owned by a root; its methods run outside it, as a click handler does.
    const { controller, dispose } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      controller: createHarnessInstallController(
        {
          install: async (id) => {
            asked.push(`install ${id}`)
            return status(id, 'installing')
          },
          status: async (id) => {
            asked.push(`status ${id}`)
            return replies.shift()!
          },
        },
        { sleep: async () => undefined, onReady: (done) => ready.push(done.harnessId) }
      ),
    }))
    const settled = controller.install('pi')
    expect(controller.view('pi')).toEqual({ state: 'installing' })
    expect(controller.busy()).toBe(true)
    await settled
    expect(controller.view('pi')).toEqual({ state: 'ready' })
    expect(controller.busy()).toBe(false)
    dispose()
    expect(asked).toEqual(['install pi', 'status pi', 'status pi'])
    expect(ready).toEqual(['pi'])
  })

  test('a failed install says so in plain words and never shows the installer output', async () => {
    const { controller, dispose } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      controller: createHarnessInstallController({
        install: async (id) =>
          status(id, 'failed', { lastErrorCode: 'unavailable', lastError: 'curl: (6) host' }),
        status: async (id) => status(id, 'absent'),
      }),
    }))
    await controller.install('codex')
    expect(controller.view('codex')).toEqual({
      state: 'failed',
      error: 'Codex could not be installed. Try again.',
    })
    dispose()
  })

  test('a refused request is a failure, not an endless install', async () => {
    const { controller, dispose } = createRoot((disposeRoot) => ({
      dispose: disposeRoot,
      controller: createHarnessInstallController({
        install: async () => {
          throw new Error('refused')
        },
        status: async (id) => status(id, 'absent'),
      }),
    }))
    expect(await controller.install('pi')).toBeUndefined()
    expect(controller.view('pi')?.state).toBe('failed')
    dispose()
  })

  test('an installer that could not be downloaded asks about the connection', () => {
    expect(
      installFailureText('Pi', status('pi', 'failed', { lastErrorCode: 'remote_unavailable' }))
    ).toBe('Pi could not be downloaded. Check your connection and try again.')
  })

  test('the npm prerequisite is passed on as the host words it', () => {
    expect(
      installFailureText(
        'Gemini CLI',
        status('gemini', 'failed', {
          lastErrorCode: 'capability_unavailable',
          lastError: 'Gemini CLI installs with npm, and npm was not found. Install Node.js first.',
        })
      )
    ).toBe('Gemini CLI installs with npm, and npm was not found. Install Node.js first.')
  })
})

describe('harness install picker', () => {
  test('Claude Code, Codex, Antigravity and Pi lead with Install; the rest wait behind Discover more', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const installs: string[] = []
    const dispose = render(() => {
      const controller = createHarnessInstallController({
        install: async (id) => {
          installs.push(id)
          return status(id, 'installing')
        },
        status: async (id) => status(id, 'installing'),
      })
      return (
        <HarnessInstallPicker
          controller={controller}
          installed={new Set(['codex'])}
          platform="darwin"
        />
      )
    }, host)
    const recommended = host.querySelector('[aria-label="Recommended harnesses"]')!
    expect([...recommended.querySelectorAll('li')].map((item) => item.textContent)).toEqual([
      'Claude CodeInstall',
      'CodexInstalled',
      'AntigravityInstall',
      'PiInstall',
    ])
    const discover = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Discover more'
    )!
    expect(host.querySelector('[aria-label="More harnesses"]')).toBeNull()
    discover.click()
    await flush()
    const more = host.querySelector('[aria-label="More harnesses"]')!
    expect(more.textContent).toContain('OpenCode')
    expect(more.textContent).not.toContain('Claude Code')
    ;(host.querySelector('[aria-label="Install Pi"]') as HTMLButtonElement).click()
    await flush()
    expect(installs).toEqual(['pi'])
    // A spinner says it is installing, never loading text.
    const installing = host.querySelector('[aria-label="Install Pi"]')!
    expect(installing.querySelector('[data-slot="spinner"]')).not.toBeNull()
    expect(installing.textContent).not.toContain('…')
    dispose()
    host.remove()
  })

  test('an install keeps the keyboard and is announced; a failed one is named as it reads', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const results = [status('pi', 'failed'), status('pi', 'ready')]
    const settle: Array<() => void> = []
    const dispose = render(() => {
      const controller = createHarnessInstallController({
        install: () =>
          new Promise((resolve) => settle.push(() => resolve(results.shift() as never))),
        status: async (id) => status(id, 'installing'),
      })
      return (
        <HarnessInstallPicker controller={controller} installed={new Set()} platform="darwin" />
      )
    }, host)
    const said = () => host.querySelector('[role="status"]')?.textContent
    const pi = host.querySelector<HTMLButtonElement>('[aria-label="Install Pi"]')!
    pi.focus()
    pi.click()
    await flush()
    expect(said()).toBe('Installing Pi')
    // A disabled button would have dropped the focus.
    expect(pi.disabled).toBe(false)
    expect(pi.getAttribute('aria-disabled')).toBe('true')
    settle.shift()!()
    await flush()
    expect(pi.textContent).toBe('Try again')
    expect(pi.getAttribute('aria-label')).toBe('Try again: install Pi')
    pi.click()
    await flush()
    settle.shift()!()
    await flush()
    expect(said()).toBe('Pi installed')
    expect(document.activeElement?.textContent).toBe('Installed')
    dispose()
    host.remove()
  })

  // Dec 2 feedback: the dialog scrolled sideways. The three cards share the row, and the rest are
  // a carousel that scrolls on its own.
  test('the four cards fit the row and Discover more scrolls sideways on its own', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const dispose = render(() => {
      const controller = createHarnessInstallController({
        install: async (id) => status(id, 'installing'),
        status: async (id) => status(id, 'installing'),
      })
      return (
        <HarnessInstallPicker controller={controller} installed={new Set()} platform="darwin" />
      )
    }, host)
    flushSync()
    const picker = host.querySelector('[data-harness-install-picker]')!
    // The dialog's body is a grid: without min-w-0 a wide row widens the dialog itself.
    expect(picker.classList.contains('min-w-0')).toBe(true)
    const cards = [...host.querySelectorAll('[aria-label="Recommended harnesses"] > li')]
    expect(cards).toHaveLength(4)
    for (const card of cards) expect(card.classList.contains('min-w-0')).toBe(true)
    ;[...host.querySelectorAll('button')]
      .find((button) => button.textContent === 'Discover more')!
      .click()
    flushSync()
    const more = host.querySelector('[aria-label="More harnesses"]')!
    const carousel = more.closest('[data-slot="scroll-area"]')!
    expect(carousel).not.toBeNull()
    expect(carousel.classList.contains('overflow-x-auto')).toBe(true)
    expect(carousel.classList.contains('snap-x')).toBe(true)
    expect(more.querySelector('li')!.classList.contains('snap-start')).toBe(true)
    dispose()
    host.remove()
  })

  test('an install already running when Settings opens is followed to its end', async () => {
    const states = ['installing', 'installing', 'ready'] as const
    let reads = 0
    const ready: string[] = []
    const installs: string[] = []
    const controller = createHarnessInstallController(
      {
        install: async (id) => {
          installs.push(id)
          return status(id, 'installing')
        },
        status: async (id) => status(id, states[reads++] ?? 'ready'),
      },
      { onReady: (settled) => ready.push(settled.harnessId), sleep: async () => undefined }
    )
    await controller.resume('codex')
    expect(installs).toEqual([])
    expect(ready).toEqual(['codex'])
    // An install that is not running leaves the row as it is.
    const idle = createHarnessInstallController({
      install: async (id) => status(id, 'installing'),
      status: async (id) => status(id, 'failed'),
    })
    await idle.resume('codex')
    expect(idle.view('codex')).toBeUndefined()
  })

  test('a harness with no unattended installer on this platform links its homepage', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const opened: string[] = []
    const dispose = render(() => {
      const controller = createHarnessInstallController({
        install: async (id) => status(id, 'installing'),
        status: async (id) => status(id, 'installing'),
      })
      return (
        <HarnessInstallPicker
          controller={controller}
          installed={new Set()}
          platform="win32"
          openLink={(url) => opened.push(url)}
        />
      )
    }, host)
    flushSync()
    const discover = [...host.querySelectorAll('button')].find(
      (button) => button.textContent === 'Discover more'
    )!
    discover.click()
    // Solid 2 applies the open on the next flush.
    flushSync()
    const get = [...host.querySelectorAll('[aria-label="More harnesses"] button')].find((button) =>
      button.closest('li')?.textContent?.includes('OpenCode')
    ) as HTMLButtonElement
    expect(get.textContent).toBe('Get')
    // Every link-out reads Get, so its name says which harness it gets.
    expect(get.getAttribute('aria-label')).toBe('Get OpenCode')
    get.click()
    flushSync()
    expect(opened).toEqual(['https://opencode.ai'])
    dispose()
    host.remove()
  })
})

describe('harness install dialog', () => {
  // The terminal's launch menu installs with the dialog closed, and a person can press Not now
  // while an install runs: its failure is still said.
  test('a failed install is a toast while the dialog is closed', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    let controller!: ReturnType<typeof createHarnessInstallController>
    const dispose = render(() => {
      controller = createHarnessInstallController({
        install: async (id) => status(id, 'failed', { lastErrorCode: 'unavailable' }),
        status: async (id) => status(id, 'absent'),
      })
      return (
        <HarnessInstallDialog
          open={false}
          onOpenChange={() => undefined}
          controller={controller}
          installed={new Set()}
          platform="darwin"
        />
      )
    }, host)
    toasts.length = 0
    await controller.install('claude-code')
    flushSync()
    expect(toasts).toEqual(['Claude Code could not be installed. Try again.'])
    // The next failure is told on its own, without the first one's text again.
    await controller.install('codex')
    flushSync()
    expect(toasts.slice(1)).toEqual(['Codex could not be installed. Try again.'])
    dispose()
    host.remove()
  })

  test('a failed install is a toast after the view it was started from is gone', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    let controller!: ReturnType<typeof createHarnessInstallController>
    const answer = Promise.withResolvers<never>()
    const dispose = render(() => {
      controller = createHarnessInstallController({
        install: () => answer.promise,
        status: async (id) => status(id, 'absent'),
      })
      return (
        <HarnessInstallDialog
          open
          onOpenChange={() => undefined}
          controller={controller}
          installed={new Set()}
          platform="darwin"
        />
      )
    }, host)
    toasts.length = 0
    const install = controller.install('claude-code')
    dispose()
    host.remove()
    answer.resolve(status('claude-code', 'failed', { lastErrorCode: 'remote_unavailable' }))
    await install
    flushSync()
    expect(toasts).toEqual([
      'Claude Code could not be downloaded. Check your connection and try again.',
    ])
  })
})
