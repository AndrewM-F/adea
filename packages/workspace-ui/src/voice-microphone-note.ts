// The one line under Settings › Voice › Microphone that says why access is not simply allowed.
// The framework panel shows the state ("Denied", "Unavailable"); the desktop shell adds a
// `reason` to the permission report (apps/desktop/shell/src/voice.ts), and this turns it into
// copy and, where the person can fix it, an Open System Settings action.
import type { VoiceClient, VoicePermission } from '@adea-ai/app-framework/voice'

import { voiceCapabilitiesChanged } from './voice-dictation'

export type MicrophoneNote = Readonly<{ text: string; openSettings: boolean }>

const NOTES: Readonly<Record<string, MicrophoneNote>> = Object.freeze({
  denied: { text: 'ADEA is off under Privacy & Security › Microphone.', openSettings: true },
  restricted: {
    text: 'Microphone access is managed by your organization or Screen Time.',
    openSettings: false,
  },
  no_input_device: { text: 'No microphone is connected.', openSettings: false },
  speech_denied: {
    text: 'Speech Recognition is off for ADEA under Privacy & Security.',
    openSettings: false,
  },
  voice_unavailable: {
    text: 'Microphone is allowed, but the voice helper is missing from this build.',
    openSettings: false,
  },
})

/** The note for a permission report, or undefined when there is nothing to explain. */
export function microphoneNote(
  permission: VoicePermission | undefined
): MicrophoneNote | undefined {
  const reason = (permission as { reason?: unknown } | undefined)?.reason
  return typeof reason === 'string' ? NOTES[reason] : undefined
}

/**
 * The client with its permission answers reported to `onPermission`, both from Check
 * microphone and from the capabilities the panel loads. What Check microphone or a language
 * installed or removed changes is told to the microphones on screen, even after the panel closed.
 * Everything else is the client's own.
 */
export function observePermission(
  client: VoiceClient,
  onPermission: (permission: VoicePermission) => void
): VoiceClient {
  return Object.create(client, {
    permission: {
      value: async (request?: boolean) => {
        const permission = await client.permission(request)
        onPermission(permission)
        if (request) voiceCapabilitiesChanged(client)
        return permission
      },
    },
    capabilities: {
      value: async (locale?: string) => {
        const view = await client.capabilities(locale)
        onPermission(view.permission)
        return view
      },
    },
    installAssets: {
      value: async (...args: Parameters<VoiceClient['installAssets']>) => {
        const install = await client.installAssets(...args)
        install.done.then(
          () => voiceCapabilitiesChanged(client),
          () => undefined
        )
        return install
      },
    },
    releaseAssets: {
      value: async (locale: string) => {
        const released = await client.releaseAssets(locale)
        voiceCapabilitiesChanged(client)
        return released
      },
    },
  }) as VoiceClient
}

/** The desktop client's Open System Settings for the microphone, when it has one. */
export function microphoneSettingsOpener(
  client: VoiceClient
): (() => Promise<unknown>) | undefined {
  const open = (client as { openMicrophoneSettings?: unknown }).openMicrophoneSettings
  return typeof open === 'function' ? () => Promise.resolve(open.call(client)) : undefined
}
