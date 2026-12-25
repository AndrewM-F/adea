// Settings › Notifications › Completion sound, the shell side (completion-sound.ts): the
// synthesized clips, the fixed player argv per platform, one chime for runs finishing together,
// the custom clip copy, and how a finished turn's chime and notification share the sound.
import { describe, expect, test } from 'bun:test'

import { FilePickerBusyError } from '../shell/src/folder-picker'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { defaultNotificationPreferences } from '@adea-ai/types/notification-preferences'
import { createCommandSurface } from '../shell/src/commands'
import {
  completionSoundCommand,
  createCompletionSoundPlayer,
  chimesWithoutNotification,
  deliverRunNotification,
  synthesizeCompletionSound,
  type RunNotificationSettings,
} from '../shell/src/notifications/completion-sound'
import type { ChatNotification } from '@adea-ai/dev-view/chat/notifications'
import { normalizeNotificationPreferences } from '../../../packages/types/src/notification-preferences'

function withDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'adea-completion-sound-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  let result: T
  try {
    result = run(dir)
  } catch (error) {
    cleanup()
    throw error
  }
  if (result instanceof Promise) return result.finally(cleanup) as T
  cleanup()
  return result
}

const intent = (kind: ChatNotification['kind']): ChatNotification => ({
  id: `run:1:${kind}`,
  kind,
  runtimeSessionId: 'session-1',
  title: 'Conversation session-',
  body: 'Conversation completed',
  generation: 1,
})

describe('completion sound clips', () => {
  test.each(['chime', 'bell', 'pop'] as const)('%s is a short, quiet 16-bit mono WAV', (sound) => {
    const wav = synthesizeCompletionSound(sound)
    const view = new DataView(wav.buffer)
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF')
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe('WAVE')
    expect(view.getUint16(22, true)).toBe(1)
    expect(view.getUint16(34, true)).toBe(16)
    const frames = view.getUint32(40, true) / 2
    expect(frames / view.getUint32(24, true)).toBeLessThanOrEqual(1.5)
    let peak = 0
    for (let frame = 0; frame < frames; frame++)
      peak = Math.max(peak, Math.abs(view.getInt16(44 + frame * 2, true)))
    // Subtle: well under full scale, and silent at the very end.
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThan(32_767 * 0.5)
    expect(view.getInt16(44 + (frames - 1) * 2, true)).toBe(0)
  })
})

describe('completion sound player argv', () => {
  const none = () => null
  test('macOS uses afplay', () => {
    expect(completionSoundCommand('darwin', '/d/chime.wav', none)).toEqual([
      '/usr/bin/afplay',
      '/d/chime.wav',
    ])
  })
  test('Linux takes the first player it finds, and none means no sound', () => {
    const found = (name: string) => (name === 'paplay' ? '/usr/bin/paplay' : null)
    expect(completionSoundCommand('linux', '/d/chime.wav', found)).toEqual([
      '/usr/bin/paplay',
      '/d/chime.wav',
    ])
    expect(completionSoundCommand('linux', '/d/chime.wav', none)).toBeUndefined()
  })
  test('Linux does not send M4A to libsndfile or compressed audio to aplay', () => {
    const onlyPipewire = (name: string) => (name === 'pw-play' ? '/usr/bin/pw-play' : null)
    expect(completionSoundCommand('linux', '/d/custom.m4a', onlyPipewire)).toBeUndefined()
    const onlyAlsa = (name: string) => (name === 'aplay' ? '/usr/bin/aplay' : null)
    expect(completionSoundCommand('linux', '/d/custom.mp3', onlyAlsa)).toBeUndefined()
    expect(completionSoundCommand('linux', '/d/custom.wav', onlyAlsa)?.[0]).toBe('/usr/bin/aplay')
  })
  test('Windows plays a WAV with SoundPlayer and other formats with MediaPlayer', () => {
    const wav = completionSoundCommand('win32', "C:\\d\\it's.wav", none)!
    expect(wav[0]).toBe('powershell.exe')
    expect(wav.at(-1)).toContain(
      "(New-Object System.Media.SoundPlayer 'C:\\d\\it''s.wav').PlaySync()"
    )
    expect(completionSoundCommand('win32', 'C:\\d\\custom.mp3', none)!.at(-1)).toContain(
      'MediaPlayer'
    )
  })
})

describe('completion sound player', () => {
  test('writes the clip once, plays it, and plays once for runs finishing together', () =>
    withDir(async (dir) => {
      const spawned: (readonly string[])[] = []
      let clock = 0
      const player = createCompletionSoundPlayer({
        dataDir: dir,
        platform: 'darwin',
        spawn: async (argv) => {
          spawned.push(argv)
          return true
        },
        now: () => clock,
      })
      expect(await player.play('off')).toBe(false)
      expect(await player.play('chime')).toBe(true)
      expect(await player.play('chime')).toBe(true)
      clock = 2_000
      expect(await player.play('bell')).toBe(true)
      expect(await player.preview('pop')).toBe(true)
      expect(spawned.map((argv) => argv[1]!.split(/[\\/]/).at(-1))).toEqual([
        'chime.wav',
        'bell.wav',
        'pop.wav',
      ])
      expect(readdirSync(join(dir, 'desktop-state', 'sounds')).toSorted()).toEqual([
        'bell.wav',
        'chime.wav',
        'pop.wav',
      ])
    }))

  // A file size limit makes the system take part of a write and refuse the rest, like a full disk.
  test.skipIf(process.platform === 'win32')(
    'a built-in clip a full disk cut off is not kept, and plays once there is room',
    () =>
      withDir(async (dir) => {
        const child = Bun.spawnSync(
          [
            'sh',
            '-c',
            `trap '' XFSZ; ulimit -f 4; exec "$0" -e "$1"`,
            process.execPath,
            `import { createCompletionSoundPlayer } from ${JSON.stringify(join(import.meta.dir, '../shell/src/notifications/completion-sound.ts'))}
             const player = createCompletionSoundPlayer({ dataDir: ${JSON.stringify(dir)}, platform: 'darwin', spawn: async () => true })
             console.log(await player.play('chime'))`,
          ],
          { stderr: 'inherit' }
        )
        expect(child.stdout.toString()).toBe('false\n')
        const player = createCompletionSoundPlayer({
          dataDir: dir,
          platform: 'darwin',
          spawn: async () => true,
        })
        expect(await player.play('chime')).toBe(true)
        const clip = readFileSync(join(dir, 'desktop-state', 'sounds', 'chime.wav'))
        expect(clip.equals(synthesizeCompletionSound('chime'))).toBe(true)
      })
  )

  test('a custom clip is copied, named, played, and replaced by the next one', () =>
    withDir(async (dir) => {
      const source = join(dir, 'ding.mp3')
      writeFileSync(source, 'mp3 bytes')
      const spawned: (readonly string[])[] = []
      let picks: readonly string[] = [source]
      const player = createCompletionSoundPlayer({
        dataDir: dir,
        platform: 'darwin',
        spawn: async (argv) => {
          spawned.push(argv)
          return true
        },
        pickFile: async () => picks,
      })
      expect(player.status()).toEqual({ customName: null })
      // Custom with no clip yet falls back to the chime.
      await player.preview('custom')
      expect(spawned.at(-1)![1]).toEndWith('chime.wav')

      expect(await player.chooseCustom()).toEqual({ chosen: true, customName: 'ding.mp3' })
      expect(player.status()).toEqual({ customName: 'ding.mp3' })
      await player.preview('custom')
      expect(spawned.at(-1)![1]).toEndWith('custom.mp3')
      expect(readFileSync(spawned.at(-1)![1]!, 'utf8')).toBe('mp3 bytes')

      const wav = join(dir, 'tone.wav')
      writeFileSync(wav, 'wav bytes')
      picks = [wav]
      expect(await player.chooseCustom()).toEqual({ chosen: true, customName: 'tone.wav' })
      const kept = readdirSync(join(dir, 'desktop-state', 'sounds')).filter((name) =>
        name.startsWith('custom.')
      )
      expect(kept).toEqual(['custom.wav'])
    }))

  test.skipIf(process.platform === 'win32')(
    'a long clip ends when the next one starts and when ADEA quits',
    () =>
      withDir(async (dir) => {
        // A stand-in for the system's player, with a clip that would play for half a minute.
        const program = join(dir, 'player')
        writeFileSync(program, '#!/bin/sh\nexec /bin/sleep 30\n', { mode: 0o755 })
        const player = createCompletionSoundPlayer({
          dataDir: dir,
          platform: 'linux',
          which: (name) => (name === 'pw-play' ? program : null),
        })
        const first = player.preview('chime')
        await Bun.sleep(100)
        const second = player.preview('bell')
        // Ended by the next one, not failed: a failure would post a second, audible notification.
        expect(await Promise.race([first, Bun.sleep(5_000)])).toBe(true)
        await Bun.sleep(100)
        player.stop()
        expect(await Promise.race([second, Bun.sleep(5_000)])).toBe(true)
      }),
    15_000
  )

  test('M4A decode failure reports false and never starts the audio player', () =>
    withDir(async (dir) => {
      const source = join(dir, 'broken.m4a')
      writeFileSync(source, 'not audio')
      const calls: string[][] = []
      const player = createCompletionSoundPlayer({
        dataDir: dir,
        platform: 'linux',
        which: (name) => (['ffmpeg', 'pw-play'].includes(name) ? name : null),
        spawn: async (argv) => {
          calls.push([...argv])
          return false
        },
        pickFile: async () => [source],
      })
      expect((await player.chooseCustom()).chosen).toBe(true)
      expect(await player.preview('custom')).toBe(false)
      expect(calls).toHaveLength(1)
      expect(calls[0]![0]).toBe('ffmpeg')
      expect(
        readdirSync(join(dir, 'desktop-state', 'sounds')).some((name) => name.startsWith('decode-'))
      ).toBe(false)
    }))

  test('files a quit left in the middle of a clip are cleared at the next start', () =>
    withDir((dir) => {
      const sounds = join(dir, 'desktop-state', 'sounds')
      mkdirSync(sounds, { recursive: true })
      for (const name of ['decode-1.wav', 'incoming-2.mp3', 'custom.m4a', 'custom-name.txt'])
        writeFileSync(join(sounds, name), 'x')
      createCompletionSoundPlayer({ dataDir: dir, platform: 'linux' })
      expect(readdirSync(sounds).toSorted()).toEqual(['custom-name.txt', 'custom.m4a'])
    }))

  test('cancelled, unsupported and oversized picks keep the previous choice', () =>
    withDir(async (dir) => {
      const text = join(dir, 'notes.txt')
      writeFileSync(text, 'x')
      const big = join(dir, 'long.wav')
      writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1))
      let picks: readonly string[] = []
      let busy = false
      const player = createCompletionSoundPlayer({
        dataDir: dir,
        platform: 'darwin',
        spawn: async () => true,
        pickFile: async () => {
          if (busy) throw new FilePickerBusyError()
          return picks
        },
      })
      expect(await player.chooseCustom()).toEqual({ chosen: false, reason: 'cancelled' })
      busy = true
      expect(await player.chooseCustom()).toEqual({ chosen: false, reason: 'dialog_open' })
      busy = false
      picks = [text]
      expect(await player.chooseCustom()).toEqual({ chosen: false, reason: 'unsupported_format' })
      picks = [big]
      expect(await player.chooseCustom()).toEqual({ chosen: false, reason: 'too_large' })
      expect(player.status()).toEqual({ customName: null })
    }))
})

describe('a custom clip that cannot be copied', () => {
  test('keeps the clip the person already had', () =>
    withDir(async (dir) => {
      const source = join(dir, 'ding.mp3')
      writeFileSync(source, 'mp3 bytes')
      const folder = join(dir, 'unreadable.wav')
      mkdirSync(folder)
      let picks: readonly string[] = [source]
      const player = createCompletionSoundPlayer({
        dataDir: dir,
        platform: 'darwin',
        spawn: async () => true,
        pickFile: async () => picks,
      })
      await player.chooseCustom()
      picks = [folder]
      await expect(player.chooseCustom()).rejects.toThrow()
      expect(player.status()).toEqual({ customName: 'ding.mp3' })
      // Picking ADEA's own copy keeps it too.
      const kept = join(dir, 'desktop-state', 'sounds', 'custom.mp3')
      picks = [kept]
      expect((await player.chooseCustom()).chosen).toBe(true)
      expect(readFileSync(kept, 'utf8')).toBe('mp3 bytes')
    }))
})

describe('finished turn delivery', () => {
  test('the chime plays on its own when Turn finished is off or the OS mutes ADEA', () => {
    const { quietHours } = defaultNotificationPreferences
    expect(chimesWithoutNotification('completed', [{ reason: 'opted_out' }], quietHours)).toBe(true)
    expect(
      chimesWithoutNotification('completed', [{ reason: 'muted_destination' }], quietHours)
    ).toBe(true)
    for (const reason of ['quiet_hours', 'replay', 'transport_failed'])
      expect(chimesWithoutNotification('completed', [{ reason }], quietHours)).toBe(false)
    expect(chimesWithoutNotification('failed', [{ reason: 'muted_destination' }], quietHours)).toBe(
      false
    )
  })

  const settings = (patch: Partial<RunNotificationSettings>): RunNotificationSettings => ({
    enabledKinds: new Set(['completed', 'failed']),
    sound: true,
    completionSound: 'chime',
    ...patch,
  })

  async function deliver(kind: ChatNotification['kind'], patch: Partial<RunNotificationSettings>) {
    const calls: string[] = []
    deliverRunNotification(intent(kind), settings(patch), {
      notify: (_, options) => calls.push(`notify sound=${options.sound}`),
      playCompletion: async (sound) => {
        calls.push(`play ${sound}`)
        return true
      },
    })
    await Promise.resolve()
    return calls
  }

  test('a finished turn chimes and its notification goes out silent', async () => {
    expect(await deliver('completed', {})).toEqual(['notify sound=false', 'play chime'])
  })
  test('the chime plays even with the Turn finished notification off', async () => {
    expect(await deliver('completed', { enabledKinds: new Set() })).toEqual(['play chime'])
  })
  test('with the chime off the notification keeps the system sound setting', async () => {
    expect(await deliver('completed', { completionSound: 'off' })).toEqual(['notify sound=true'])
    expect(await deliver('completed', { completionSound: 'off', sound: false })).toEqual([
      'notify sound=false',
    ])
  })
  test('other kinds never chime', async () => {
    expect(await deliver('failed', {})).toEqual(['notify sound=true'])
  })
  test('failed playback gets an audible fallback without delaying the first notification', async () => {
    const calls: string[] = []
    let finish!: (played: boolean) => void
    deliverRunNotification(intent('completed'), settings({}), {
      notify: (_, options) => calls.push(`notify sound=${options.sound}`),
      playCompletion: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    })
    expect(calls).toEqual(['notify sound=false'])
    finish(false)
    await Promise.resolve()
    expect(calls).toEqual(['notify sound=false', 'notify sound=true'])
  })
  test('failed playback respects a muted system notification', async () => {
    const calls: string[] = []
    deliverRunNotification(intent('completed'), settings({ sound: false }), {
      notify: (_, options) => calls.push(`notify sound=${options.sound}`),
      playCompletion: async () => false,
    })
    await Promise.resolve()
    expect(calls).toEqual(['notify sound=false'])
  })
})

describe('completion sound preference and commands', () => {
  test('defaults to the chime and keeps only known choices', () => {
    expect(normalizeNotificationPreferences(undefined).completionSound).toBe('chime')
    expect(normalizeNotificationPreferences({ completionSound: 'bell' }).completionSound).toBe(
      'bell'
    )
    expect(normalizeNotificationPreferences({ completionSound: 'siren' }).completionSound).toBe(
      'chime'
    )
  })

  test('preview takes only a fixed choice; status and choose go to the player', async () => {
    await withDir(async (dir) => {
      const previewed: string[] = []
      const invoke = createCommandSurface(dir, {
        completionSound: {
          play: async () => false,
          preview: async (sound) => {
            previewed.push(sound)
            return true
          },
          status: () => ({ customName: 'ding.mp3' }),
          chooseCustom: async () => ({ chosen: false, reason: 'cancelled' }),
        },
      })
      expect(await invoke('completion_sound_preview', { sound: 'pop' })).toEqual({
        ok: true,
        value: { played: true },
      })
      expect(await invoke('completion_sound_preview', { sound: '/etc/passwd' })).toEqual({
        ok: false,
        error: 'invalid completion sound',
      })
      expect(previewed).toEqual(['pop'])
      expect(await invoke('completion_sound_status')).toEqual({
        ok: true,
        value: { customName: 'ding.mp3' },
      })
      expect(await invoke('completion_sound_choose')).toEqual({
        ok: true,
        value: { chosen: false, reason: 'cancelled' },
      })
    })
  })
})
