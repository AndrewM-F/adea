// The short chime ADEA plays when a turn finishes while the person is elsewhere (Settings ›
// Notifications › Completion sound). The built-in clips are synthesized here, so the app ships no
// audio files and every clip is original: each is a few soft sine partials under an exponential
// decay, written once to the data folder as a WAV and played with the platform's own command-line
// player. A custom clip is a copy of the file the person picked, kept next to them.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

import { writeFileDurably } from '../durable-file'
import { FilePickerBusyError } from '../folder-picker'
import { withTelemetryOptOut } from '../telemetry-opt-out'
import type { CompletionSound, QuietHours } from '@adea-ai/types/notification-preferences'
import {
  quietHoursActive,
  type ChatNotification,
  type ChatNotificationKind,
} from '@adea-ai/dev-view/chat/notifications'
import { systemTimeZone } from './activity-delivery'

export type BuiltInCompletionSound = Exclude<CompletionSound, 'off' | 'custom'>

const SAMPLE_RATE = 44_100

type Tone = Readonly<{ frequency: number; gain: number; decay: number; delay?: number }>

/** Each clip: its length and the partials summed into it. Peaks stay low so the sound is subtle. */
const CLIPS: Readonly<
  Record<
    BuiltInCompletionSound,
    Readonly<{ seconds: number; partials: readonly Tone[]; sweep?: number }>
  >
> = {
  // Two notes a fourth apart (A5 then D6), the second slightly softer.
  chime: {
    seconds: 1.1,
    partials: [
      { frequency: 880, gain: 0.22, decay: 0.28 },
      { frequency: 1760, gain: 0.04, decay: 0.12 },
      { frequency: 1174.66, gain: 0.18, decay: 0.38, delay: 0.12 },
      { frequency: 2349.32, gain: 0.03, decay: 0.14, delay: 0.12 },
    ],
  },
  // One struck note (C6) with the bell's inharmonic overtones fading first.
  bell: {
    seconds: 1.4,
    partials: [
      { frequency: 1046.5, gain: 0.2, decay: 0.55 },
      { frequency: 1046.5 * 2.76, gain: 0.05, decay: 0.18 },
      { frequency: 1046.5 * 5.4, gain: 0.02, decay: 0.08 },
    ],
  },
  // A short rising drop: one partial gliding up an octave.
  pop: {
    seconds: 0.35,
    sweep: 0.06,
    partials: [{ frequency: 620, gain: 0.26, decay: 0.07 }],
  },
}

/** A 16-bit mono PCM WAV of one built-in clip. */
export function synthesizeCompletionSound(sound: BuiltInCompletionSound): Uint8Array {
  const clip = CLIPS[sound]
  const frames = Math.round(clip.seconds * SAMPLE_RATE)
  const bytes = new Uint8Array(44 + frames * 2)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++)
      view.setUint8(offset + index, value.charCodeAt(index))
  }
  text(0, 'RIFF')
  view.setUint32(4, 36 + frames * 2, true)
  text(8, 'WAVE')
  text(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  text(36, 'data')
  view.setUint32(40, frames * 2, true)

  // A 5 ms attack avoids a click at each note's start; the tail fades to silence by the end.
  const attack = 0.005
  const phases = clip.partials.map(() => 0)
  for (let frame = 0; frame < frames; frame++) {
    const time = frame / SAMPLE_RATE
    let sample = 0
    clip.partials.forEach((partial, index) => {
      const local = time - (partial.delay ?? 0)
      if (local < 0) return
      const glide = clip.sweep ? 1 + Math.min(local / clip.sweep, 1) : 1
      phases[index]! += (2 * Math.PI * partial.frequency * glide) / SAMPLE_RATE
      const envelope = Math.min(local / attack, 1) * Math.exp(-local / partial.decay)
      sample += Math.sin(phases[index]!) * partial.gain * envelope
    })
    const fade = Math.min((clip.seconds - time) / 0.05, 1)
    const value = Math.max(-1, Math.min(1, sample * fade))
    view.setInt16(44 + frame * 2, Math.round(value * 32_767), true)
  }
  return bytes
}

/** Formats accepted by the picker; availability depends on installed decoders. */
const CUSTOM_SOUND_EXTENSIONS = ['.wav', '.mp3', '.m4a', '.aiff', '.aif', '.ogg', '.flac'] as const
/** A completion sound is a short clip; anything larger is refused rather than copied. */
const CUSTOM_SOUND_MAX_BYTES = 5 * 1024 * 1024

type CompletionSoundStatus = Readonly<{ customName: string | null }>

type CustomSoundChoice =
  | Readonly<{ chosen: true; customName: string }>
  | Readonly<{
      chosen: false
      reason:
        | 'cancelled'
        | 'dialog_open'
        | 'unsupported_format'
        | 'too_large'
        | 'player_unavailable'
    }>

type Spawn = (argv: readonly string[]) => Promise<boolean>

/** The fixed argv that plays `file` on this platform, or undefined where no player is found. */
export function completionSoundCommand(
  platform: NodeJS.Platform,
  file: string,
  which: (command: string) => string | null
): readonly string[] | undefined {
  if (platform === 'darwin') return ['/usr/bin/afplay', file]
  if (platform === 'win32') {
    // The path is always inside the data folder and named by ADEA; quotes are still escaped.
    const quoted = `'${file.replaceAll("'", "''")}'`
    const script =
      extname(file).toLowerCase() === '.wav'
        ? `(New-Object System.Media.SoundPlayer ${quoted}).PlaySync()`
        : `Add-Type -AssemblyName PresentationCore; $script:done = $false; $script:failed = $false; $p = New-Object System.Windows.Media.MediaPlayer; $p.add_MediaEnded({ $script:done = $true }); $p.add_MediaFailed({ $script:failed = $true; $script:done = $true }); $p.Open([uri]${quoted}); $p.Play(); while (-not $script:done) { [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke([action]{}, [System.Windows.Threading.DispatcherPriority]::Background); Start-Sleep -Milliseconds 50 }; $p.Close(); if ($script:failed) { exit 1 }`
    return [
      'powershell.exe',
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      `$ErrorActionPreference = 'Stop'; try { ${script} } catch { exit 1 }`,
    ]
  }
  const extension = extname(file).toLowerCase()
  // libsndfile-based players cannot open M4A; aplay accepts PCM WAV only.
  // ffplay is deliberately excluded: it returns zero even on decoder failures.
  const candidates = [
    ...(extension === '.m4a'
      ? []
      : [
          ['pw-play', file],
          ['paplay', file],
        ]),
    ...(extension === '.wav' ? [['aplay', '-q', file]] : []),
  ]
  for (const candidate of candidates) {
    const path = which(candidate[0]!)
    if (path) return [path, ...candidate.slice(1)]
  }
  return undefined
}

/** Several runs finishing together play one chime. */
const REPEAT_WINDOW_MS = 1_500

export type CompletionSoundPlayer = Readonly<{
  /** Plays the chosen sound and resolves true on success or intentional coalescing. */
  play(sound: CompletionSound): Promise<boolean>
  /** Settings' preview: like `play`, without the repeat window. */
  preview(sound: CompletionSound): Promise<boolean>
  status(): CompletionSoundStatus
  /** Opens the file picker and keeps a copy of the clip the person picked. */
  chooseCustom(): Promise<CustomSoundChoice>
  /** Ends the sound playing now: the player would go on after ADEA quits. */
  stop(): void
}>

export function createCompletionSoundPlayer(input: {
  dataDir: string
  platform?: NodeJS.Platform
  which?: (command: string) => string | null
  spawn?: Spawn
  now?: () => number
  pickFile?: () => Promise<readonly string[]>
}): CompletionSoundPlayer {
  const platform = input.platform ?? process.platform
  const which = input.which ?? ((command: string) => Bun.which(command))
  /** The player or decoder running now; `turn` counts the sounds started or ended. */
  let playing: Readonly<{ kill(): void }> | undefined
  let turn = 0
  const spawn: Spawn =
    input.spawn ??
    (async (argv) => {
      const child = Bun.spawn([...argv], {
        env: withTelemetryOptOut(process.env),
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
      })
      playing = child
      const exitCode = await child.exited
      if (playing === child) playing = undefined
      return exitCode === 0
    })
  const now = input.now ?? Date.now
  const soundsDir = join(input.dataDir, 'desktop-state', 'sounds')
  let lastPlayed = Number.NEGATIVE_INFINITY

  // A quit in the middle of a decoded clip leaves its WAV, tens of megabytes for a few minutes.
  try {
    for (const name of readdirSync(soundsDir))
      if (/^(decode|incoming)-/.test(name)) rmSync(join(soundsDir, name), { force: true })
  } catch {
    // No sound was ever kept, or the folder cannot be read: playing still works without this.
  }

  function customFile(): string | undefined {
    try {
      const name = readdirSync(soundsDir).find((entry) => entry.startsWith('custom.'))
      return name ? join(soundsDir, name) : undefined
    } catch {
      return undefined
    }
  }

  function builtInFile(sound: BuiltInCompletionSound): string {
    const file = join(soundsDir, `${sound}.wav`)
    if (!existsSync(file)) {
      // Whole or not at all: a file that exists is never written again.
      writeFileDurably(file, synthesizeCompletionSound(sound))
    }
    return file
  }

  function stop(): void {
    turn++
    playing?.kill()
    playing = undefined
  }

  /** A custom clip can last minutes: the next sound ends it instead of playing over it. */
  async function start(sound: CompletionSound): Promise<boolean> {
    if (sound === 'off') return false
    stop()
    const own = turn
    const played = await playFile(sound, () => turn !== own)
    // One that was ended early was heard.
    return played || turn !== own
  }

  async function playFile(
    sound: BuiltInCompletionSound | 'custom',
    ended: () => boolean
  ): Promise<boolean> {
    try {
      // A custom choice whose file is gone falls back to the default chime.
      const file =
        (sound === 'custom' ? customFile() : undefined) ??
        builtInFile(sound === 'custom' ? 'chime' : sound)
      if (platform === 'linux' && extname(file).toLowerCase() === '.m4a') {
        const ffmpeg = which('ffmpeg')
        if (!ffmpeg) return false
        const converted = join(soundsDir, `decode-${randomUUID()}.wav`)
        try {
          if (
            !(await spawn([
              ffmpeg,
              '-nostdin',
              '-v',
              'error',
              '-xerror',
              '-y',
              '-i',
              file,
              converted,
            ]))
          )
            return false
          const argv = completionSoundCommand(platform, converted, which)
          return argv && !ended() ? await spawn(argv) : false
        } finally {
          rmSync(converted, { force: true })
        }
      }
      const argv = completionSoundCommand(platform, file, which)
      return argv ? await spawn(argv) : false
    } catch {
      // A sound is never worth an error on the notification path.
      return false
    }
  }

  return {
    async play(sound) {
      if (sound === 'off') return false
      // A coalesced notification intentionally shares the preceding sound.
      if (now() - lastPlayed < REPEAT_WINDOW_MS) return true
      lastPlayed = now()
      const played = await start(sound)
      if (!played) lastPlayed = Number.NEGATIVE_INFINITY
      return played
    },
    preview: start,
    status() {
      const file = customFile()
      return { customName: file ? readCustomName(file) : null }
    },
    async chooseCustom() {
      if (!input.pickFile) return { chosen: false, reason: 'cancelled' }
      // A Linux desktop with no chooser rejects the pick: nothing was chosen.
      const picks = await input
        .pickFile()
        .catch((error: unknown) => (error instanceof FilePickerBusyError ? null : []))
      if (!picks) return { chosen: false, reason: 'dialog_open' }
      const [picked] = picks
      if (!picked) return { chosen: false, reason: 'cancelled' }
      const extension = extname(picked).toLowerCase()
      if (!(CUSTOM_SOUND_EXTENSIONS as readonly string[]).includes(extension))
        return { chosen: false, reason: 'unsupported_format' }
      const playable =
        platform === 'linux' && extension === '.m4a'
          ? !!which('ffmpeg') && !!completionSoundCommand(platform, 'decoded.wav', which)
          : !!completionSoundCommand(platform, picked, which)
      if (!playable) return { chosen: false, reason: 'player_unavailable' }
      if (statSync(picked).size > CUSTOM_SOUND_MAX_BYTES)
        return { chosen: false, reason: 'too_large' }
      mkdirSync(soundsDir, { recursive: true, mode: 0o700 })
      // Copied beside the clip in use first: a file that cannot be read leaves that one as it was.
      const target = join(soundsDir, `custom${extension}`)
      const incoming = join(soundsDir, `incoming-${randomUUID()}${extension}`)
      try {
        copyFileSync(picked, incoming)
        const previous = customFile()
        renameSync(incoming, target)
        if (previous && previous !== target) rmSync(previous, { force: true })
      } finally {
        rmSync(incoming, { force: true })
      }
      writeFileSync(join(soundsDir, 'custom-name.txt'), basename(picked).slice(0, 200))
      return { chosen: true, customName: readCustomName(target) }
    },
    stop,
  }

  function readCustomName(file: string): string {
    try {
      return readFileSync(join(soundsDir, 'custom-name.txt'), 'utf8').trim() || basename(file)
    } catch {
      return basename(file)
    }
  }
}

export type RunNotificationSettings = Readonly<{
  enabledKinds: ReadonlySet<ChatNotificationKind>
  sound: boolean
  completionSound: CompletionSound
}>

/**
 * Whether a finished turn whose notification was not sent still chimes: the person turned Turn
 * finished off, or the system mutes ADEA's notifications. The chime is its own setting and needs
 * neither. Quiet hours and replays stay silent; the outcome names the switch before the clock, so
 * quiet hours are checked here.
 */
export function chimesWithoutNotification(
  kind: ChatNotificationKind,
  outcomes: readonly Readonly<{ reason: string }>[],
  quietHours: QuietHours,
  now: Date = new Date()
): boolean {
  return (
    kind === 'completed' &&
    outcomes.some(({ reason }) => reason === 'opted_out' || reason === 'muted_destination') &&
    !quietHoursActive(quietHours, now, systemTimeZone())
  )
}

/**
 * Deliver one run notification. A finished turn plays the completion sound, and its notification
 * (when that is on) goes out silent; if playback fails, an audible fallback is sent when enabled.
 * Every other kind keeps the system sound setting.
 */
export function deliverRunNotification(
  intent: ChatNotification,
  settings: RunNotificationSettings,
  deliver: Readonly<{
    notify: (intent: ChatNotification, options: Readonly<{ sound: boolean }>) => void
    playCompletion: (sound: CompletionSound) => Promise<boolean>
  }>
): void {
  const chimes = intent.kind === 'completed' && settings.completionSound !== 'off'
  const notify = settings.enabledKinds.has(intent.kind)
  if (notify) deliver.notify(intent, { sound: chimes ? false : settings.sound })
  if (chimes) {
    // A failed decoder can only be discovered after the native notification was sent.
    // Send a fallback audible notification rather than silently losing the alert.
    void deliver.playCompletion(settings.completionSound).then(
      (played) => {
        if (!played && notify && settings.sound) deliver.notify(intent, { sound: true })
      },
      () => {
        if (notify && settings.sound) deliver.notify(intent, { sound: true })
      }
    )
  }
}
