/*
 * A voice client's dictation as the shared dictation button's source: the framework's
 * `createDictation` (state, partials, errors) plus why dictation cannot run here, so every surface
 * (Agent composer, terminal toolbar, Chat UI composer) shows the same disabled button with the
 * same reason instead of failing on click.
 */
import {
  createDictation,
  type VoiceCapabilitiesView,
  type VoiceClient,
} from '@adea-ai/app-framework/voice'
import type { DictationSource } from '@adea-ai/dev-view/dictation'
import { createSignal, onCleanup } from 'solid-js'

export const DICTATION_DESKTOP_ONLY = 'Dictation is available in ADEA Desktop'

/** Platform gaps a web client reports; on the web they read as "use ADEA Desktop". */
const DESKTOP_ONLY_REASONS = new Set([
  'unsupportedPlatform',
  'unsupportedOperatingSystem',
  'unsupportedDevice',
  'providerNotRegistered',
])

/** Why speech to text cannot run with these capabilities, in tooltip words; undefined when it can. */
export function dictationUnavailableReason(view: VoiceCapabilitiesView): string | undefined {
  const decision = view.speechToText
  if (decision.route && decision.availability.status === 'available') return undefined
  if (decision.availability.status === 'available') return DICTATION_DESKTOP_ONLY
  const { reason, message } = decision.availability.unavailable
  return view.platform === 'web' && DESKTOP_ONLY_REASONS.has(reason)
    ? DICTATION_DESKTOP_ONLY
    : message
}

/**
 * One capabilities request per client, shared by every dictation on screen (each terminal toolbar
 * makes its own dictation). A settings change drops it.
 */
const sharedCapabilities = new WeakMap<VoiceClient, Promise<VoiceCapabilitiesView>>()
const watched = new WeakSet<VoiceClient>()

function capabilitiesOf(client: VoiceClient): Promise<VoiceCapabilitiesView> {
  if (!watched.has(client)) {
    watched.add(client)
    client.settings.subscribe(() => sharedCapabilities.delete(client))
  }
  let pending = sharedCapabilities.get(client)
  if (!pending) {
    pending = client.capabilities()
    pending.catch(() => sharedCapabilities.delete(client))
    sharedCapabilities.set(client, pending)
  }
  return pending
}

export type VoiceDictation = ReturnType<typeof createDictation> & DictationSource

/** Call inside the surface's owner: the dictation cancels itself when the owner goes. */
export function createVoiceDictation(client: VoiceClient | undefined): VoiceDictation {
  const dictation = createDictation(client)
  // Disabled until the engines answer, so a click never races the first capabilities read.
  const [unavailable, setUnavailable] = createSignal<string | undefined>(
    client ? 'Checking dictation' : DICTATION_DESKTOP_ONLY
  )
  if (client) {
    let generation = 0
    let alive = true
    const check = () => {
      const mine = ++generation
      capabilitiesOf(client).then(
        (view) => {
          if (alive && mine === generation) setUnavailable(dictationUnavailableReason(view))
        },
        (error: unknown) => {
          if (alive && mine === generation)
            setUnavailable(error instanceof Error ? error.message : 'Dictation is unavailable')
        }
      )
    }
    check()
    const unsubscribe = client.settings.subscribe(check)
    onCleanup(() => {
      alive = false
      unsubscribe()
    })
  }
  return { ...dictation, unavailable }
}
