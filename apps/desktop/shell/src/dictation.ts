// Composer dictation, the shell side. The bundled Chromium cannot do it: its Web Speech API sends
// the audio to a remote speech service, which Adea never does with a person's voice. So on a Mac the
// shell runs a small bundled helper (`dictation-helper/adea-dictate`, built from
// `shell/native/dictation/main.swift`) that listens through the system recognizer and
// recognizes on this device only. The helper speaks one JSON object per line on stdout:
//
//   {"event":"listening"}                      the microphone is open
//   {"event":"final","text":"…"}               the person stopped talking; this is what they said
//   {"event":"error","code":"denied"|…}        it could not run (see `HelperErrorCode`)
//   {"event":"permission","state":"granted"|"denied"|"prompt"|"unavailable"}   answer to --permission
//
// The renderer names nothing but a language preference; argv is fixed here. Where there is no helper
// (not a Mac, a development shell, a build that could not compile it) `status()` says unavailable and
// every other command refuses, so the app shows no dictation instead of a button that cannot work.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type DictationPermission = 'granted' | 'denied' | 'prompt' | 'unavailable'

export type DictationStatus = Readonly<{ available: boolean; label: string }>

export type Dictation = Readonly<{
  status(): DictationStatus
  /** Asks (when `request` is set) or reads the microphone and speech-recognition permissions. */
  permission(request: boolean): Promise<DictationPermission>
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
])

/** The longest a single listen may run before the shell stops it, even if the helper does not. */
export const MAX_LISTEN_MS = 75_000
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

export function bunDictationSpawn(argv: readonly string[]): DictationProcess {
  const child = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' })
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
          const event = parseEvent(line)
          if (event?.event === 'final') text = typeof event.text === 'string' ? event.text : ''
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
