/**
 * ADEA's speech: the framework voice host (`@adea-ai/app-framework/voice-host`) over the pinned
 * Voice helpers the build stages into `Resources/app/voice-helpers` (scripts/stage-shell.mjs,
 * voice-helpers.lock.json). Engines, routing, errors and privacy rules are Voice's; this file only
 * carries the framework's voice services over ADEA's command channel.
 *
 * The channel reports a thrown command error as a bare message, so the `voice` command never
 * throws: it answers `{ ok: true, value }` or `{ ok: false, code, message }`, and the renderer's
 * transport turns the latter back into a typed `VoiceError`.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createVoiceHost, type VoiceHost } from '@adea-ai/app-framework/voice-host'
import { resolveVoiceHelperPaths } from '@adea-ai/app-framework/voice-build'

import type { MacPermissionReport } from '../../../../packages/types/src/desktop-permissions'
import type { MacPermissionService } from './desktop-permissions'

export type VoiceCommandReply =
  | { ok: true; value: unknown }
  | { ok: false; code: string; message: string }

/**
 * Where the staged helpers are: beside the packaged bundle (`Resources/app/voice-helpers`, i.e.
 * `../voice-helpers` from `bun/index.js`), or, for a shell run from source (development, the
 * headless test shell), the stage directory `shell/build/voice-helpers`.
 */
export function voiceHelpersDir(
  bundleDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  // A shell run from source (an end-to-end run with a scripted helper) may name its helpers; a
  // packaged app always runs the helpers it was built with.
  if (env.ADEA_VOICE_HELPERS_DIR && !bundleDir.includes('.app/')) return env.ADEA_VOICE_HELPERS_DIR
  const packaged = join(bundleDir, '..', 'voice-helpers')
  if (existsSync(packaged)) return packaged
  return join(bundleDir, '..', '..', 'build', 'voice-helpers')
}

export function createShellVoice(options: { bundleDir: string; log?: (message: string) => void }) {
  const paths = resolveVoiceHelperPaths(voiceHelpersDir(options.bundleDir))
  const host = createVoiceHost({
    helpers: { voice: paths.voice, transcribe: paths.transcribe, tts: paths.tts },
    ...(options.log ? { log: options.log } : {}),
  })
  if (paths.unavailable) options.log?.(`voice: unavailable in this build: ${paths.unavailable}`)
  return host
}

/**
 * Why microphone access is not simply allowed, for the one line under Settings › Voice ›
 * Microphone. `voice_unavailable`: the microphone is fine but this build's Voice helper could not
 * answer (missing from the build, or it failed).
 */
type MicrophoneReason =
  | 'denied'
  | 'restricted'
  | 'no_input_device'
  | 'speech_denied'
  | 'voice_unavailable'

/** The Voice permission report (`@adea-ai/voice/desktop`), plus ADEA's reason. */
type VoicePermissionReport = {
  state: 'granted' | 'denied' | 'prompt' | 'unavailable'
  microphone: string
  speech: string
  reason?: MicrophoneReason
}

/** The shell's own microphone authority: the Adea process asks, so TCC lists ADEA. */
export type MicrophoneAuthority = Pick<MacPermissionService, 'probe' | 'request'>

const PERMISSION_SERVICE = 'voice.permission'
const CAPABILITIES_SERVICE = 'voice.capabilities'

function failure(error: unknown): { ok: false; code: string; message: string } {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'failed'
  const message = error instanceof Error ? error.message : 'Voice failed.'
  return { ok: false, code, message }
}

function isPermissionReport(value: unknown): value is VoicePermissionReport {
  return (
    !!value && typeof value === 'object' && typeof (value as { state?: unknown }).state === 'string'
  )
}

/**
 * The microphone half comes from the Adea process (`measured`), which is the identity macOS
 * attributes the grant to; the speech-recognition half, when there is one, from the helper.
 * A helper that could not answer no longer turns a known microphone state into "Unavailable".
 */
export function combineMicrophonePermission(
  measured: MacPermissionReport,
  helper: VoicePermissionReport | undefined
): VoicePermissionReport {
  const speech = helper?.speech ?? 'unknown'
  if (measured.state === 'denied') {
    const restricted = measured.note === 'restricted'
    return {
      state: 'denied',
      microphone: restricted ? 'restricted' : 'denied',
      speech,
      reason: restricted ? 'restricted' : 'denied',
    }
  }
  const noDevice = measured.note === 'no_input_device'
  if (measured.state === 'not_determined') {
    return {
      state: 'prompt',
      microphone: 'prompt',
      speech,
      ...(noDevice ? { reason: 'no_input_device' as const } : {}),
    }
  }
  // Granted.
  if (noDevice)
    return { state: 'unavailable', microphone: 'granted', speech, reason: 'no_input_device' }
  if (!helper || helper.state === 'unavailable')
    return { state: 'granted', microphone: 'granted', speech, reason: 'voice_unavailable' }
  if (helper.speech === 'denied' || helper.speech === 'restricted')
    return { state: 'denied', microphone: 'granted', speech, reason: 'speech_denied' }
  return { state: helper.state, microphone: 'granted', speech }
}

async function measuredMicrophone(
  microphone: MicrophoneAuthority | undefined,
  request: boolean
): Promise<MacPermissionReport | undefined> {
  if (!microphone) return undefined
  try {
    const report = request
      ? (await microphone.request('microphone')).report
      : await microphone.probe('microphone')
    // No in-process answer (not macOS, AVFoundation did not load): the helper's answer stands.
    return report.state === 'unavailable' ? undefined : report
  } catch {
    return undefined
  }
}

/** The `voice` command: `{ service: 'voice.capabilities', input: {...} }`. */
export async function runVoiceCommand(
  host: VoiceHost | undefined,
  args: unknown,
  options: { microphone?: MicrophoneAuthority } = {}
): Promise<VoiceCommandReply> {
  const service = (args as { service?: unknown } | null)?.service
  const input = (args as { input?: unknown } | null)?.input ?? null
  if (service === PERMISSION_SERVICE) {
    const request = (input as { request?: unknown } | null)?.request === true
    // Ask from the Adea process first: the prompt then names ADEA and the grant lands on it, and
    // the helper (which also captures audio) inherits an answered permission.
    const measured = await measuredMicrophone(options.microphone, request)
    if (measured) {
      let helper: VoicePermissionReport | undefined
      if (host?.handles(service)) {
        try {
          const value = await host.handle(service, input)
          if (isPermissionReport(value)) helper = value
        } catch {
          helper = undefined
        }
      }
      return { ok: true, value: combineMicrophonePermission(measured, helper) }
    }
  }
  if (!host) return { ok: false, code: 'unavailable', message: 'Voice is not available here.' }
  if (typeof service !== 'string' || !host.handles(service))
    return { ok: false, code: 'bad_request', message: 'Unknown voice service.' }
  try {
    const value = await host.handle(service, input)
    if (service === CAPABILITIES_SERVICE && value && typeof value === 'object') {
      const measured = await measuredMicrophone(options.microphone, false)
      const reported = (value as { permission?: unknown }).permission
      if (measured)
        return {
          ok: true,
          value: {
            ...value,
            permission: combineMicrophonePermission(
              measured,
              isPermissionReport(reported) ? reported : undefined
            ),
          },
        }
    }
    return { ok: true, value }
  } catch (error) {
    return failure(error)
  }
}
