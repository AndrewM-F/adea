// Composer dictation over the shell's `dictation_*` commands (apps/desktop/shell/src/dictation.ts).
// The shell recognizes speech on this Mac; the renderer only starts and stops a listen and receives
// the text. There is no provider when the shell reports none (not a Mac, or a build without the
// helper), so Settings and the composer show their "not available" state instead of a dead button.
import type { TranscriptionProvider } from '@adea-ai/workspace-ui/platform'

import { invoke } from './desktop-bridge'

type DictationStatus = Readonly<{ available?: unknown; label?: unknown }>
type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>

const PERMISSIONS = new Set(['granted', 'denied', 'prompt', 'unavailable'])

export function createDesktopTranscriptionProvider(
  label: string,
  call: Invoke = invoke
): TranscriptionProvider {
  return {
    id: 'desktop-on-device',
    label,
    async requestPermission() {
      const state = await call<unknown>('dictation_permission', { request: true })
      return typeof state === 'string' && PERMISSIONS.has(state)
        ? (state as 'granted' | 'denied' | 'prompt' | 'unavailable')
        : 'unavailable'
    },
    async start() {
      let cancelled = false
      const completion = call<{ text?: unknown }>('dictation_start').then((result) => {
        if (cancelled) throw new Error('dictation_cancelled')
        return { text: typeof result?.text === 'string' ? result.text : '' }
      })
      // A cancelled listen rejects on purpose; the composer has already moved on.
      completion.catch(() => undefined)
      return {
        completion,
        cancel() {
          cancelled = true
          void call('dictation_cancel').catch(() => undefined)
        },
      }
    },
  }
}

/**
 * The provider for this shell, or undefined when it offers no dictation or does not answer (an
 * older shell without the commands refuses them, which reads the same).
 */
export async function loadDesktopTranscriptionProvider(
  call: Invoke = invoke
): Promise<TranscriptionProvider | undefined> {
  try {
    const status = await call<DictationStatus | null>('dictation_status')
    if (status?.available !== true) return undefined
    return createDesktopTranscriptionProvider(
      typeof status.label === 'string' && status.label !== ''
        ? status.label
        : 'on-device dictation',
      call
    )
  } catch {
    return undefined
  }
}
