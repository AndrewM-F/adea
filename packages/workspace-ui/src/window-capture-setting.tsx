import { notify } from '@adea-ai/app-ui/lib/notify'
import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onCleanup, onSettled, Show } from 'solid-js'

import {
  WINDOW_CAPTURE_SHORTCUTS,
  windowCaptureOutcomeText,
  type WindowCaptureService,
  type WindowCaptureShortcut,
  type WindowCaptureStatus,
} from './platform'

/** A shortcut as this computer's keyboard names it. */
export function windowCaptureShortcutLabel(shortcut: WindowCaptureShortcut, mac: boolean): string {
  return shortcut
    .split('+')
    .map((key) =>
      key === 'CommandOrControl'
        ? mac
          ? '⌘'
          : 'Ctrl'
        : key === 'Alt'
          ? mac
            ? '⌥'
            : 'Alt'
          : key === 'Shift'
            ? mac
              ? '⇧'
              : 'Shift'
            : key === 'Semicolon'
              ? ';'
              : key
    )
    .join(mac ? '' : '+')
}

/** Why capture cannot run here, or what is missing; undefined when it is ready. */
export function windowCaptureNotice(status: WindowCaptureStatus): string | undefined {
  if (!status.supported)
    switch (status.unsupportedReason) {
      case 'windows_not_yet':
        return 'Window capture is not available on Windows yet.'
      case 'wayland_compositor':
        return 'This desktop has no window picker ADEA supports yet. Hyprland (Omarchy) and X11 are supported.'
      case 'no_picker_tool':
        return 'Install hyprshot (Hyprland) or ImageMagick (X11) to pick a window.'
      default:
        return 'Window capture is not available on this computer.'
    }
  if (status.permission === 'denied' || status.permission === 'not_determined')
    return 'ADEA needs Screen Recording to capture a window. Allow it in System Settings, then reopen ADEA.'
  if (status.shortcutState === 'conflict')
    return 'Another app uses this shortcut. Pick another one.'
  if (status.shortcutState === 'unavailable' && status.enabled)
    return 'This version of the app cannot listen for a shortcut. Use Capture now.'
  return undefined
}

/**
 * Settings › App › Capture a window (adea#406): the opt-in shortcut and its key, Capture now, and
 * what stands in the way (an unsupported desktop, Screen Recording, a shortcut another app holds).
 * While a window is being picked, Capture now becomes Cancel. Outcomes are toasts. A capture is
 * reviewed before it joins a chat draft; nothing is sent on its own.
 */
export function WindowCaptureSetting(props: { service: WindowCaptureService }) {
  const [status, setStatus] = createSignal<WindowCaptureStatus | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [picking, setPicking] = createSignal(false)
  const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
  const refresh = () => void props.service.status().then(setStatus, () => undefined)
  onSettled(() => {
    void props.service.status().then(setStatus, () => setStatus(undefined))
  })
  // A pick the shortcut starts or ends while Settings is open shows here as well.
  const unwatch = props.service.watch?.(() => refresh())
  onCleanup(() => unwatch?.())
  const save = async (enabled: boolean, shortcut: WindowCaptureShortcut) => {
    setBusy(true)
    try {
      setStatus(await props.service.setSettings({ enabled, shortcut }))
    } catch {
      notify('error', 'Could not change this.', { key: 'window-capture' })
    } finally {
      setBusy(false)
    }
  }
  const captureNow = async () => {
    setPicking(true)
    try {
      const text = windowCaptureOutcomeText(await props.service.captureNow())
      if (text) notify('error', text, { key: 'window-capture' })
    } catch {
      notify('error', 'The window could not be captured.', { key: 'window-capture' })
    } finally {
      setPicking(false)
      refresh()
    }
  }
  const cancel = () => void props.service.cancel().catch(() => undefined)
  return (
    <Show when={status()}>
      {(current) => (
        <SettingsRow
          label="Capture a window"
          help="Pick another app's window and review the image before it joins a chat draft. Nothing is sent on its own."
        >
          <div class="flex flex-col items-end gap-2">
            <div class="flex items-center gap-3">
              <Show when={current().supported}>
                <NativeSelect
                  aria-label="Window capture shortcut"
                  value={current().shortcut}
                  disabled={busy() || !current().enabled}
                  options={WINDOW_CAPTURE_SHORTCUTS.map((shortcut) => ({
                    value: shortcut,
                    label: windowCaptureShortcutLabel(shortcut, mac),
                  }))}
                  onChange={(event) =>
                    void save(true, event.currentTarget.value as WindowCaptureShortcut)
                  }
                />
                <Show
                  when={picking() || current().capturing}
                  fallback={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy()}
                      onClick={() => void captureNow()}
                    >
                      Capture now
                    </Button>
                  }
                >
                  <Button type="button" variant="outline" size="sm" onClick={cancel}>
                    Cancel
                  </Button>
                </Show>
              </Show>
              <Switch
                checked={current().enabled}
                disabled={busy() || !current().supported}
                onChange={(checked: boolean) => void save(checked, current().shortcut)}
                aria-label="Capture a window with a shortcut"
                children={false}
              />
            </div>
            <Show when={windowCaptureNotice(current())}>
              {(text) => (
                <Text variant="caption" tone="muted" role="status">
                  {text()}
                </Text>
              )}
            </Show>
            <Show
              when={current().permission === 'denied' || current().permission === 'not_determined'}
            >
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void props.service.openPermissionSettings().catch(() => undefined)}
              >
                Open System Settings
              </Button>
            </Show>
          </div>
        </SettingsRow>
      )}
    </Show>
  )
}
