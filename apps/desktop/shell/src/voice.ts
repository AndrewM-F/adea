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

/** The `voice` command: `{ service: 'voice.capabilities', input: {...} }`. */
export async function runVoiceCommand(
  host: VoiceHost | undefined,
  args: unknown
): Promise<VoiceCommandReply> {
  if (!host) return { ok: false, code: 'unavailable', message: 'Voice is not available here.' }
  const service = (args as { service?: unknown } | null)?.service
  if (typeof service !== 'string' || !host.handles(service))
    return { ok: false, code: 'bad_request', message: 'Unknown voice service.' }
  try {
    return {
      ok: true,
      value: await host.handle(service, (args as { input?: unknown }).input ?? null),
    }
  } catch (error) {
    const code =
      error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'failed'
    const message = error instanceof Error ? error.message : 'Voice failed.'
    return { ok: false, code, message }
  }
}
