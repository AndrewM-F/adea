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

export const DICTATION_DESKTOP_ONLY = 'Dictation is available in Adea Desktop'
const DICTATION_NOT_IN_BUILD = 'Dictation is not included in this build'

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
  if (view.platform === 'web' && DESKTOP_ONLY_REASONS.has(reason)) return DICTATION_DESKTOP_ONLY
  // The router's own message for this names its internals (kinds, chains, provider ids).
  return reason === 'providerNotRegistered' ? DICTATION_NOT_IN_BUILD : message
}

/**
 * One capabilities request per client, shared by every dictation on screen (each terminal toolbar
 * makes its own dictation). A settings change drops it, and so does an installed or removed
 * language; coming back to the window drops a refusal, which the person may have fixed elsewhere
 * (microphone access in System Settings). The framework's own voice controls keep the same rules
 * in a cache it does not export.
 */
type SharedCapabilities = {
  pending?: Promise<VoiceCapabilitiesView>
  /** The settled answer says dictation cannot run, or the engines did not answer. */
  refused: boolean
  /** Every dictation on screen, told to read the answer again. */
  readers: Set<() => void>
}
const sharedCapabilities = new WeakMap<VoiceClient, SharedCapabilities>()

function sharedOf(client: VoiceClient): SharedCapabilities {
  let shared = sharedCapabilities.get(client)
  if (!shared) {
    const created: SharedCapabilities = { refused: false, readers: new Set() }
    sharedCapabilities.set(client, created)
    client.settings.subscribe(() => {
      created.pending = undefined
    })
    shared = created
  }
  return shared
}

function capabilitiesOf(client: VoiceClient): Promise<VoiceCapabilitiesView> {
  const shared = sharedOf(client)
  if (shared.pending) return shared.pending
  const pending = client.capabilities()
  shared.pending = pending
  shared.refused = false
  // An older request that settles late says nothing about the newer one.
  pending.then(
    (view) => {
      if (shared.pending === pending)
        shared.refused = dictationUnavailableReason(view) !== undefined
    },
    () => {
      if (shared.pending !== pending) return
      shared.pending = undefined
      shared.refused = true
    }
  )
  return pending
}

/** What this device can run changed without a settings change: every microphone asks once more. */
export function voiceCapabilitiesChanged(client: VoiceClient): void {
  const shared = sharedOf(client)
  shared.pending = undefined
  shared.refused = false
  for (const read of shared.readers) read()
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
    const shared = sharedOf(client)
    shared.readers.add(check)
    // The first dictation to hear of the focus asks for all of them.
    const onReturn = () => {
      if (shared.refused) voiceCapabilitiesChanged(client)
    }
    globalThis.addEventListener?.('focus', onReturn)
    onCleanup(() => {
      alive = false
      unsubscribe()
      shared.readers.delete(check)
      globalThis.removeEventListener?.('focus', onReturn)
    })
  }
  return { ...dictation, unavailable }
}
