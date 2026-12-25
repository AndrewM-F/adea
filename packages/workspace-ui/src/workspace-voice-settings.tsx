import {
  VoiceSettingsPanel,
  type VoiceClient,
  type VoicePermission,
} from '@adea-ai/app-framework/voice'
import { notifyError } from '@adea-ai/app-ui/lib/notify'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Text } from '@adea-ai/ui/components/ui/typography'
import { createSignal, onSettled, Show } from 'solid-js'

import {
  microphoneNote,
  microphoneSettingsOpener,
  observePermission,
} from './voice-microphone-note'

/**
 * The framework panel marks its switches with `data-voice-switch`, but the shared
 * `Switch` keeps arbitrary data attributes on its group wrapper. The hook means
 * the switch itself, so put it on the native `role="switch"` input that carries
 * the state; a consumer selecting the hook then finds a checkbox it can check.
 */
export default function VoiceSettings(props: { client: VoiceClient }) {
  let panel: HTMLDivElement | undefined
  // Why the microphone is not simply allowed, from the shell's reason on the permission report.
  const [permission, setPermission] = createSignal<VoicePermission>()
  const observed = observePermission(props.client, setPermission)
  // The panel reads the microphone again only when the settings change, and a sample that is
  // still starting when Settings closes would play on.
  let open = true
  const readers = new Set<Parameters<VoiceClient['settings']['subscribe']>[0]>()
  const client: VoiceClient = Object.create(observed, {
    settings: {
      value: {
        ...observed.settings,
        subscribe: (reader: Parameters<VoiceClient['settings']['subscribe']>[0]) => {
          readers.add(reader)
          const unsubscribe = observed.settings.subscribe(reader)
          return () => {
            readers.delete(reader)
            unsubscribe()
          }
        },
      },
    },
    speak: {
      value: async (...args: Parameters<VoiceClient['speak']>) => {
        const speech = await observed.speak(...args)
        if (!open) void speech.cancel().catch(() => undefined)
        return speech
      },
    },
  })
  const openSettings = microphoneSettingsOpener(props.client)
  const note = () => microphoneNote(permission())
  // Back from System Settings, or with a microphone plugged in: ask again unless it is allowed.
  const onReturn = () => {
    if (document.visibilityState !== 'visible') return
    if (permission()?.state === 'granted' && !note()) return
    for (const reader of readers) reader({ ...observed.settings.read().settings })
  }
  onSettled(() => {
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      open = false
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  })
  onSettled(() => {
    const root = panel
    if (!root) return
    const moveSwitchHooks = () => {
      for (const control of root.querySelectorAll<HTMLElement>('[data-voice-switch]')) {
        const input = control.querySelector<HTMLInputElement>('input[role="switch"]')
        if (!input) continue
        const marker = control.getAttribute('data-voice-switch')
        control.removeAttribute('data-voice-switch')
        if (marker !== null) input.setAttribute('data-voice-switch', marker)
      }
    }
    moveSwitchHooks()
    const observer = new MutationObserver(moveSwitchHooks)
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-voice-switch'],
    })
    return () => observer.disconnect()
  })
  return (
    <div class="contents" ref={(element) => (panel = element)}>
      <VoiceSettingsPanel client={client} />
      <Show when={note()}>
        {(current) => (
          <div class="flex min-w-0 items-center gap-2" data-voice-microphone-note>
            <span class="min-w-0 truncate">
              <Text variant="caption" tone="muted">
                {current().text}
              </Text>
            </span>
            <Show when={current().openSettings && openSettings !== undefined}>
              <ActionButton
                type="button"
                variant="outline"
                size="sm"
                tooltip="Open Privacy & Security › Microphone"
                onClick={() =>
                  void openSettings?.().catch(() =>
                    notifyError('Could not open System Settings.', { key: 'voice-microphone' })
                  )
                }
              >
                Open System Settings
              </ActionButton>
            </Show>
          </div>
        )}
      </Show>
    </div>
  )
}
