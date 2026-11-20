// One-click harness install: the controller follows an install until it settles, and the picker
// shows Claude Code, Codex and Pi up front with the rest behind Discover more. The DOM is
// registered before the components load because Solid's browser build decides what it is when it
// is imported.
import { afterAll, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

GlobalRegistrator.register()

const { delegateEvents, render } = await import('@solidjs/web')
delegateEvents(['click'])
const { createRoot, flush: flushSync } = await import('solid-js')
const { createHarnessInstallController, installFailureText } =
  await import('../src/harness-install')
const { HarnessInstallPicker } = await import('../src/harness-install-picker')

afterAll(() => GlobalRegistrator.unregister())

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
  test('Claude Code, Codex and Pi lead with Install; the rest wait behind Discover more', async () => {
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
    expect(host.querySelector('[aria-label="Install Pi"]')!.textContent).toBe('Installing…')
    dispose()
    host.remove()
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
