// Dictation and read aloud in the desktop app: the framework's voice client over the shell's
// `voice` command (apps/desktop/shell/src/voice.ts), which carries the framework voice services to
// the pinned Voice helpers. The shell answers `{ ok, value }` or `{ ok: false, code, message }`, so
// a typed error (busy, denied, no_speech, unavailable…) reaches the UI with its code intact.
import {
  createDesktopVoiceClient,
  type VoiceClient,
  type VoiceServiceName,
} from '@adea-ai/app-framework/voice'

import { invoke as bridgeInvoke, pickDesktopFolder } from './desktop-bridge'

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>
type Reply = { ok: true; value: unknown } | { ok: false; code: string; message: string }

/** The error a transport throws for a typed shell refusal; the voice client reads its `code`. */
class DesktopVoiceError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'DesktopVoiceError'
    this.code = code
  }
}

export function createDesktopVoice(invoke: Invoke = bridgeInvoke): VoiceClient {
  const client = createDesktopVoiceClient({
    transport: {
      async invoke(service: VoiceServiceName, input: unknown) {
        const reply = await invoke<Reply>('voice', { service, input })
        if (reply && reply.ok === true) return reply.value
        if (reply && reply.ok === false) throw new DesktopVoiceError(reply.code, reply.message)
        throw new DesktopVoiceError('unavailable', 'This version of ADEA cannot use voice.')
      },
    },
    pickFolder: async () => (await pickDesktopFolder()) ?? undefined,
  })
  // Settings › Voice › Microphone offers this when access is off: the shell opens its fixed
  // Privacy & Security › Microphone pane (desktop-permissions.ts), never a client URL.
  const openMicrophoneSettings = async () => {
    await invoke('desktop_permissions_open_settings', { permissionId: 'microphone' })
  }
  return Object.isExtensible(client) ? Object.assign(client, { openMicrophoneSettings }) : client
}
