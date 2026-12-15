import { SettingsRow } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { NativeSelect } from '@adea-ai/ui/components/ui/native-select'
import { Switch } from '@adea-ai/ui/components/ui/switch'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onSettled, Show } from 'solid-js'

import {
  WINDOW_CAPTURE_SHORTCUTS,
  type WindowCaptureOutcome,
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

/** What a manual capture reports, when it did not hand a capture over. */
export function windowCaptureOutcomeText(outcome: WindowCaptureOutcome): string | undefined {
  switch (outcome.status) {
    case 'captured':
    case 'cancelled':
      return undefined
    case 'permission_denied':
      return 'Screen Recording is not allowed for ADEA.'
    case 'busy':
      return 'A window is already being picked.'
    case 'timeout':
      return 'No window was picked in time.'
    case 'too_large':
      return 'That capture is too large.'
    case 'no_workspace':
      return 'Open a workspace first.'
    default:
      return 'The window could not be captured.'
  }
}

/**
 * Settings › App › Capture a window (adea#406): the opt-in shortcut and its key, Capture now, and
 * what stands in the way (an unsupported desktop, Screen Recording, a shortcut another app holds).
 * A capture is reviewed before it joins a chat draft; nothing is sent on its own.
 */
export function WindowCaptureSetting(props: { service: WindowCaptureService }) {
  const [status, setStatus] = createSignal<WindowCaptureStatus | undefined>()
  const [busy, setBusy] = createSignal(false)
  const [note, setNote] = createSignal<string | undefined>()
  const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
  onSettled(() => {
    void props.service.status().then(setStatus, () => setStatus(undefined))
  })
  const save = async (enabled: boolean, shortcut: WindowCaptureShortcut) => {
    setBusy(true)
    setNote(undefined)
    try {
      setStatus(await props.service.setSettings({ enabled, shortcut }))
    } catch {
      setNote('Could not change this.')
    } finally {
      setBusy(false)
    }
  }
  const captureNow = async () => {
    setBusy(true)
    setNote(undefined)
    try {
      setNote(windowCaptureOutcomeText(await props.service.captureNow()))
    } catch {
      setNote('The window could not be captured.')
    } finally {
      setBusy(false)
      void props.service.status().then(setStatus, () => undefined)
    }
  }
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
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy() || current().capturing}
                  onClick={() => void captureNow()}
                >
                  Capture now
                </Button>
              </Show>
              <Switch
                checked={current().enabled}
                disabled={busy() || !current().supported}
                onChange={(checked: boolean) => void save(checked, current().shortcut)}
                aria-label="Capture a window with a shortcut"
                children={false}
              />
            </div>
            <Show when={note() ?? windowCaptureNotice(current())}>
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
