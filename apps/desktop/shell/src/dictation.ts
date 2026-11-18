// Composer dictation, the shell side. The bundled Chromium cannot do it: its Web Speech API sends
// the audio to a remote speech service, which Adea never does with a person's voice. So on a Mac the
// shell runs a small bundled helper (`dictation-helper/adea-dictate`, built from
// `shell/native/dictation/main.swift`) that listens through the system recognizer and
// recognizes on this device only. The helper speaks one JSON object per line on stdout:
//
//   {"event":"listening"}                      the microphone is open
//   {"event":"partial","text":"…"}             live text; a later partial REPLACES it
//   {"event":"final","text":"…"}               the person stopped talking; this is what they said
//   {"event":"error","code":"denied"|…}        it could not run (see `HelperErrorCode`)
//   {"event":"permission","state":"granted"|"denied"|"prompt"|"unavailable"}   answer to --permission
//   {"event":"status",…}                       answer to --status (capabilities + model assets)
//
// The helper is the Apple-native `adea-voice-helper` (adea-ai/misc/voice) or the legacy
// single-file build of the same protocol: this module only depends on the lines above, so
// either binary works and a partial/status-unaware helper still behaves exactly as before.
//
// The renderer names nothing but a language preference; argv is fixed here. Where there is no helper
// (not a Mac, a development shell, a build that could not compile it) `status()` says unavailable and
// every other command refuses, so the app shows no dictation instead of a button that cannot work.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type DictationPermission = 'granted' | 'denied' | 'prompt' | 'unavailable'

type DictationStatus = Readonly<{ available: boolean; label: string }>

/**
 * What the helper's `--status` reports for one language: which engines can run, which one
 * would be picked, and whether the on-device model is installed. Probed at runtime by the
 * helper, never inferred from the OS version.
 */
export type DictationCapabilities = Readonly<{
  locale: string
  analyzer: string
  legacy: string
  recommendedEngine: 'analyzer' | 'legacy' | 'none'
  assetStatus: string
  canInstall: boolean
}>

export type Dictation = Readonly<{
  status(): DictationStatus
  /** Asks (when `request` is set) or reads the microphone and speech-recognition permissions. */
  permission(request: boolean): Promise<DictationPermission>
  /**
   * The runtime capability snapshot for the saved language, or undefined when this shell
   * has no helper (or the helper predates `--status`). Never throws.
   */
  capabilities(): Promise<DictationCapabilities | undefined>
  /** Listens until the person stops talking; resolves with the recognized text. */
  start(): Promise<Readonly<{ text: string }>>
  /** Stops the current listen without a result; its `start` rejects with `dictation_cancelled`. */
  cancel(): void
}>

/** How a helper process is run; production uses Bun.spawn, tests script it. */
export type DictationProcess = Readonly<{
  lines: AsyncIterable<string>
  kill(): void
  exited: Promise<number | null>
}>
export type DictationSpawn = (argv: readonly string[]) => DictationProcess

const HELPER_ERRORS = new Set([
  'denied',
  'restricted',
  'unavailable',
  'no_speech',
  'language_unsupported',
  'failed',
  // The Apple-native helper's additions. An older helper never sends them; an older shell
  // that did not know them would have collapsed each to `failed`.
  'busy',
  'cancelled',
  'assets_missing',
  'assets_install_failed',
  'assets_locale_limit',
  'insufficient_storage',
])

/** A helper line longer than this is not a protocol event; drop it instead of buffering. */
const MAX_EVENT_LINE = 1_000_000

/** The longest a single listen may run before the shell stops it, even if the helper does not. */
const MAX_LISTEN_MS = 75_000
const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/

export const DICTATION_LABEL = 'on-device dictation'

/** The saved Dictation language, or undefined for the system language. Never reaches a shell. */
export function readDictationLocale(dataDir: string): string | undefined {
  try {
    const saved: unknown = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    )
    const value =
      saved && typeof saved === 'object'
        ? (saved as { dictationLocale?: unknown }).dictationLocale
        : ''
    return typeof value === 'string' && LOCALE.test(value.trim()) ? value.trim() : undefined
  } catch {
    return undefined
  }
}

function bunDictationSpawn(argv: readonly string[]): DictationProcess {
  const child = Bun.spawn([...argv], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  async function* lines(): AsyncGenerator<string> {
    const decoder = new TextDecoder()
    let buffered = ''
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true })
      let newline = buffered.indexOf('\n')
      while (newline >= 0) {
        yield buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        newline = buffered.indexOf('\n')
      }
    }
    if (buffered.trim() !== '') yield buffered
  }
  return { lines: lines(), kill: () => child.kill(), exited: child.exited }
}

function parseEvent(line: string): { event: string; [key: string]: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return value &&
      typeof value === 'object' &&
      typeof (value as { event?: unknown }).event === 'string'
      ? (value as { event: string })
      : undefined
  } catch {
    return undefined
  }
}

export function createDictation(options: {
  platform: string
  /** The bundled helper binary, or undefined when this shell has none. */
  helperPath: string | undefined
  /** The saved language, read at each listen so a Settings change applies to the next one. */
  locale: () => string | undefined
  /**
   * Live text while the person speaks. Each call REPLACES the previous text (a revision can
   * drop words), so render it as the in-progress run rather than appending.
   */
  onPartial?: (text: string) => void
  spawn?: DictationSpawn
  maxListenMs?: number
}): Dictation {
  const spawn = options.spawn ?? bunDictationSpawn
  const available = () =>
    options.platform === 'darwin' &&
    options.helperPath !== undefined &&
    existsSync(options.helperPath)
  const helper = (args: readonly string[]): DictationProcess => {
    if (!available()) throw new Error('dictation_unavailable')
    return spawn([options.helperPath!, ...args])
  }
  let current: { process: DictationProcess; cancelled: boolean } | undefined

  return {
    status: () => ({ available: available(), label: DICTATION_LABEL }),

    async capabilities() {
      if (!available()) return undefined
      const locale = options.locale()
      const process = helper(locale ? ['--status', '--locale', locale] : ['--status'])
      try {
        for await (const line of process.lines) {
          if (line.length > MAX_EVENT_LINE) continue
          const event = parseEvent(line)
          if (event?.event !== 'status') continue
          const recommended = event.recommendedEngine
          return {
            locale: typeof event.locale === 'string' ? event.locale : (locale ?? ''),
            analyzer: typeof event.analyzer === 'string' ? event.analyzer : 'unavailable',
            legacy: typeof event.legacy === 'string' ? event.legacy : 'unavailable',
            recommendedEngine:
              recommended === 'analyzer' || recommended === 'legacy' ? recommended : 'none',
            assetStatus: typeof event.assetStatus === 'string' ? event.assetStatus : 'unsupported',
            canInstall: event.canInstall === true,
          }
        }
      } catch {
        return undefined
      } finally {
        process.kill()
      }
      return undefined
    },

    async permission(request) {
      if (!available()) return 'unavailable'
      const process = helper([request ? '--request-permission' : '--permission'])
      try {
        for await (const line of process.lines) {
          const event = parseEvent(line)
          if (event?.event !== 'permission') continue
          return event.state === 'granted' || event.state === 'denied' || event.state === 'prompt'
            ? event.state
            : 'unavailable'
        }
      } finally {
        process.kill()
      }
      return 'unavailable'
    },

    async start() {
      if (current) throw new Error('dictation_busy')
      const locale = options.locale()
      const process = helper(locale ? ['--listen', '--locale', locale] : ['--listen'])
      const session = { process, cancelled: false }
      current = session
      const limit = setTimeout(() => process.kill(), options.maxListenMs ?? MAX_LISTEN_MS)
      try {
        let text: string | undefined
        let failure: string | undefined
        for await (const line of process.lines) {
          if (line.length > MAX_EVENT_LINE) continue
          const event = parseEvent(line)
          if (event?.event === 'partial') {
            if (options.onPartial && typeof event.text === 'string') options.onPartial(event.text)
          } else if (event?.event === 'final')
            text = typeof event.text === 'string' ? event.text : ''
          else if (event?.event === 'error')
            failure =
              typeof event.code === 'string' && HELPER_ERRORS.has(event.code)
                ? event.code
                : 'failed'
        }
        if (session.cancelled) throw new Error('dictation_cancelled')
        if (failure === 'no_speech') return { text: '' }
        if (failure) throw new Error(`dictation_${failure}`)
        if (text === undefined) throw new Error('dictation_failed')
        return { text: text.slice(0, 20_000) }
      } finally {
        clearTimeout(limit)
        process.kill()
        if (current === session) current = undefined
      }
    },

    cancel() {
      if (!current) return
      current.cancelled = true
      current.process.kill()
    },
  }
}
