// Settings › App › Capture a window (adea#406), used as a person uses it: the opt-in switch, the
// fixed shortcut list, Capture now and its Cancel, and the honest notices for what stands in the
// way. Outcomes are toasts.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

import type { WindowCaptureService, WindowCaptureStatus } from '../../src/platform'

GlobalRegistrator.register()

// Record toast titles instead of mounting a toaster; the real module goes back afterwards.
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
    error: shown,
    warning: shown,
    info: shown,
    success: shown,
    dismiss: () => undefined,
  },
}))

const { render } = await import('@solidjs/web')
const { WindowCaptureSetting, windowCaptureNotice, windowCaptureShortcutLabel } =
  await import('../../src/window-capture-setting')

const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
  toasts.length = 0
})
afterAll(async () => {
  void mock.module(TOAST_MODULE, () => realToastModule)
  await GlobalRegistrator.unregister()
})

const { until } = await import('./until')
const waitFor = (check: () => boolean, what: string) => until(check, what, 5_000)

const READY: WindowCaptureStatus = {
  supported: true,
  method: 'macos_screencapture',
  permission: 'granted',
  enabled: false,
  shortcut: 'CommandOrControl+Shift+2',
  shortcutState: 'off',
  capturing: false,
}

function mount(service: WindowCaptureService) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  disposers.push(render(() => <WindowCaptureSetting service={service} />, container))
  return {
    container,
    toggle: () => container.querySelector<HTMLInputElement>('input[type="checkbox"]'),
    select: () => container.querySelector<HTMLSelectElement>('select'),
    button: (name: string) =>
      [...container.querySelectorAll('button')].find((button) => button.textContent === name),
  }
}

describe('Capture a window', () => {
  test('is off until turned on, and saves the shortcut picked from the fixed list', async () => {
    let current = READY
    const saved: unknown[] = []
    const view = mount({
      status: async () => current,
      setSettings: async (settings) => {
        saved.push(settings)
        current = {
          ...current,
          ...settings,
          shortcutState: settings.enabled ? 'registered' : 'off',
        }
        return current
      },
      captureNow: async () => ({ status: 'cancelled' }),
      cancel: async () => undefined,
      openPermissionSettings: async () => undefined,
    })
    await waitFor(() => view.toggle() !== null, 'the switch')
    expect(view.container.textContent).toContain('Capture a window')
    expect(view.toggle()!.checked).toBe(false)
    expect(view.select()!.disabled).toBe(true)
    view.toggle()!.click()
    await waitFor(() => view.toggle()!.checked, 'the switch on')
    expect(saved).toEqual([{ enabled: true, shortcut: 'CommandOrControl+Shift+2' }])
    expect([...view.select()!.options].map((option) => option.value)).toEqual([
      'CommandOrControl+Shift+2',
      'CommandOrControl+Alt+Shift+C',
      'CommandOrControl+Shift+Semicolon',
    ])
  })

  test('Capture now reports why nothing was captured, as a toast', async () => {
    for (const [status, text] of [
      ['timeout', 'No window was picked in time.'],
      ['empty', 'No image was captured.'],
    ] as const) {
      const view = mount({
        status: async () => READY,
        setSettings: async () => READY,
        captureNow: async () => ({ status }),
        cancel: async () => undefined,
        openPermissionSettings: async () => undefined,
      })
      await waitFor(() => view.button('Capture now') !== undefined, 'Capture now')
      view.button('Capture now')!.click()
      await waitFor(() => toasts.includes(text), `the ${status} toast`)
      expect(view.container.textContent).not.toContain(text)
      for (const dispose of disposers.splice(0)) dispose()
    }
  })

  test('while a window is picked, Capture now becomes Cancel, which stops the pick', async () => {
    let finish: ((value: { status: 'cancelled' }) => void) | undefined
    let cancelled = 0
    const view = mount({
      status: async () => READY,
      setSettings: async () => READY,
      captureNow: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
      cancel: async () => {
        cancelled += 1
        finish?.({ status: 'cancelled' })
      },
      openPermissionSettings: async () => undefined,
    })
    await waitFor(() => view.button('Capture now') !== undefined, 'Capture now')
    view.button('Capture now')!.click()
    await waitFor(() => view.button('Cancel') !== undefined, 'Cancel')
    expect(view.button('Capture now')).toBeUndefined()
    view.button('Cancel')!.click()
    await waitFor(() => view.button('Capture now') !== undefined, 'Capture now again')
    expect(cancelled).toBe(1)
    // A cancel is the person's own choice: nothing to report.
    expect(toasts).toEqual([])
  })

  test('a pick the shortcut started shows Cancel, and follows the shell as it ends', async () => {
    let current: WindowCaptureStatus = { ...READY, capturing: true }
    let notifyChange: ((capturing: boolean) => void) | undefined
    const view = mount({
      status: async () => current,
      setSettings: async () => current,
      captureNow: async () => ({ status: 'busy' }),
      cancel: async () => undefined,
      watch: (listener) => {
        notifyChange = listener
        return () => {
          notifyChange = undefined
        }
      },
      openPermissionSettings: async () => undefined,
    })
    await waitFor(() => view.button('Cancel') !== undefined, 'Cancel')
    current = READY
    notifyChange!(false)
    await waitFor(() => view.button('Capture now') !== undefined, 'Capture now')
  })

  test('without Screen Recording it says so and offers System Settings', async () => {
    let opened = 0
    const view = mount({
      status: async () => ({ ...READY, permission: 'denied' }),
      setSettings: async () => READY,
      captureNow: async () => ({ status: 'permission_denied' }),
      cancel: async () => undefined,
      openPermissionSettings: async () => {
        opened += 1
      },
    })
    await waitFor(() => view.button('Open System Settings') !== undefined, 'the settings button')
    expect(view.container.textContent).toContain('needs Screen Recording')
    // The notice is the row's description, under the label, not in the control column: there it
    // widened the controls until the label broke one word per line under its help icon.
    const label = view.container.querySelector('[data-slot="settings-row-label"]')!
    const notice = [...view.container.querySelectorAll('p')].find((p) =>
      p.textContent?.includes('needs Screen Recording')
    )!
    expect(notice.id).toBe(label.id.replace(/-label$/, '-description'))
    expect(notice.closest('[data-slot="settings-row-control"]')).toBeNull()
    expect(label.parentElement!.querySelector('[data-slot="settings-row-help"]')).not.toBeNull()
    expect(label.parentElement!.contains(notice)).toBe(false)
    expect(view.select()!.getAttribute('aria-describedby')).toContain(notice.id)
    view.button('Open System Settings')!.click()
    await waitFor(() => opened === 1, 'the pane to open')
  })

  test('an unsupported desktop gets its reason and no capture controls', async () => {
    const view = mount({
      status: async () => ({
        ...READY,
        supported: false,
        unsupportedReason: 'wayland_compositor',
        permission: 'not_required',
      }),
      setSettings: async () => READY,
      captureNow: async () => ({ status: 'unsupported' }),
      cancel: async () => undefined,
      openPermissionSettings: async () => undefined,
    })
    await waitFor(() => view.toggle() !== null, 'the switch')
    expect(view.toggle()!.disabled).toBe(true)
    expect(view.button('Capture now')).toBeUndefined()
    expect(view.container.textContent).toContain('Hyprland (Omarchy) and X11 are supported')
  })

  test('names the shortcut per platform and flags a conflict', () => {
    expect(windowCaptureShortcutLabel('CommandOrControl+Shift+2', true)).toBe('⌘⇧2')
    expect(windowCaptureShortcutLabel('CommandOrControl+Shift+Semicolon', false)).toBe(
      'Ctrl+Shift+;'
    )
    expect(windowCaptureNotice({ ...READY, enabled: true, shortcutState: 'conflict' })).toContain(
      'Another app'
    )
    expect(windowCaptureNotice(READY)).toBeUndefined()
  })
})
