import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCommandSurface } from '../shell/src/commands'
import {
  createDictation,
  readDictationLocale,
  type DictationProcess,
  type DictationSpawn,
} from '../shell/src/dictation'

/** A helper process that prints the given lines, then ends; `kill` ends it early. */
function scripted(lines: readonly string[], options?: { hold?: boolean }) {
  const calls: Array<{ argv: readonly string[]; killed: boolean }> = []
  const spawn: DictationSpawn = (argv) => {
    const call = { argv, killed: false }
    calls.push(call)
    let release!: () => void
    const released = new Promise<void>((resolve) => (release = resolve))
    async function* output() {
      for (const line of lines) yield line
      if (options?.hold) await released
    }
    const process: DictationProcess = {
      lines: output(),
      kill: () => {
        call.killed = true
        release()
      },
      exited: released.then(() => 0),
    }
    return process
  }
  return { calls, spawn }
}

function withHelper<T>(run: (helperPath: string, dir: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-dictation-'))
  const helperPath = join(dir, 'adea-dictate')
  writeFileSync(helperPath, '')
  return run(helperPath, dir).finally(() => rmSync(dir, { recursive: true, force: true }))
}

describe('desktop dictation', () => {
  test('is unavailable off a Mac and without a staged helper, and refuses every command', async () => {
    await withHelper(async (helperPath) => {
      const elsewhere = createDictation({
        platform: 'linux',
        helperPath,
        locale: () => undefined,
        spawn: scripted([]).spawn,
      })
      expect(elsewhere.status().available).toBe(false)
      expect(await elsewhere.permission(true)).toBe('unavailable')
      await expect(elsewhere.start()).rejects.toThrow('dictation_unavailable')

      const unstaged = createDictation({
        platform: 'darwin',
        helperPath: undefined,
        locale: () => undefined,
      })
      expect(unstaged.status().available).toBe(false)
      const missing = createDictation({
        platform: 'darwin',
        helperPath: '/nonexistent/adea-dictate',
        locale: () => undefined,
      })
      expect(missing.status().available).toBe(false)
    })
  })

  test('a listen resolves with what the helper heard, using only fixed argv', async () => {
    await withHelper(async (helperPath) => {
      const helper = scripted(['{"event":"listening"}', '{"event":"final","text":"hello there"}'])
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => 'es-PR',
        spawn: helper.spawn,
      })
      expect(dictation.status()).toEqual({
        available: true,
        label: 'on-device dictation',
      })
      expect(await dictation.start()).toEqual({ text: 'hello there' })
      expect(helper.calls[0]!.argv).toEqual([helperPath, '--listen', '--locale', 'es-PR'])
      expect(helper.calls[0]!.killed).toBe(true)
    })
  })

  test('silence is an empty result; a helper error or a missing answer is a typed failure', async () => {
    await withHelper(async (helperPath) => {
      const run = (lines: string[]) =>
        createDictation({
          platform: 'darwin',
          helperPath,
          locale: () => undefined,
          spawn: scripted(lines).spawn,
        }).start()
      expect(await run(['{"event":"error","code":"no_speech"}'])).toEqual({
        text: '',
      })
      await expect(run(['{"event":"error","code":"denied"}'])).rejects.toThrow('dictation_denied')
      await expect(run(['{"event":"error","code":"rm -rf"}'])).rejects.toThrow('dictation_failed')
      await expect(run(['not json', '{"event":"listening"}'])).rejects.toThrow('dictation_failed')
    })
  })

  test('cancel stops the listen without a result, and one listen runs at a time', async () => {
    await withHelper(async (helperPath) => {
      const helper = scripted(['{"event":"listening"}'], { hold: true })
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        spawn: helper.spawn,
      })
      const listening = dictation.start()
      await expect(dictation.start()).rejects.toThrow('dictation_busy')
      dictation.cancel()
      await expect(listening).rejects.toThrow('dictation_cancelled')
      // The next listen starts clean.
      const again = scripted(['{"event":"final","text":"ok"}'])
      const next = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        spawn: again.spawn,
      })
      expect(await next.start()).toEqual({ text: 'ok' })
    })
  })

  test('a listen that never ends is stopped at the limit', async () => {
    await withHelper(async (helperPath) => {
      const helper = scripted(['{"event":"listening"}'], { hold: true })
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        spawn: helper.spawn,
        maxListenMs: 20,
      })
      await expect(dictation.start()).rejects.toThrow('dictation_failed')
      expect(helper.calls[0]!.killed).toBe(true)
    })
  })

  test('permission reads or requests, and maps anything unexpected to unavailable', async () => {
    await withHelper(async (helperPath) => {
      const ask = async (lines: string[], request: boolean) => {
        const helper = scripted(lines)
        const state = await createDictation({
          platform: 'darwin',
          helperPath,
          locale: () => undefined,
          spawn: helper.spawn,
        }).permission(request)
        return { state, argv: helper.calls[0]!.argv.slice(1) }
      }
      expect(await ask(['{"event":"permission","state":"granted"}'], false)).toEqual({
        state: 'granted',
        argv: ['--permission'],
      })
      expect(await ask(['{"event":"permission","state":"denied"}'], true)).toEqual({
        state: 'denied',
        argv: ['--request-permission'],
      })
      expect((await ask(['{"event":"permission","state":"maybe"}'], false)).state).toBe(
        'unavailable'
      )
      expect((await ask([], false)).state).toBe('unavailable')
    })
  })

  test('the saved language is read at each listen and only a language tag is accepted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-dictation-locale-'))
    try {
      expect(readDictationLocale(dir)).toBeUndefined()
      mkdirSync(join(dir, 'desktop-state'))
      const save = (dictationLocale: unknown) =>
        writeFileSync(
          join(dir, 'desktop-state', 'preferences.json'),
          JSON.stringify({ dictationLocale })
        )
      save('es-PR')
      expect(readDictationLocale(dir)).toBe('es-PR')
      save('  en-US ')
      expect(readDictationLocale(dir)).toBe('en-US')
      for (const bad of ['', '--listen', 'en_US; rm', 'x'.repeat(40), 7, null]) {
        save(bad)
        expect(readDictationLocale(dir)).toBeUndefined()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('dictation_* commands report unavailable without a service and delegate with one', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'adea-shell-commands-'))
    try {
      const bare = createCommandSurface(dataDir)
      expect(await bare('dictation_status')).toEqual({
        ok: true,
        value: { available: false, label: 'on-device dictation' },
      })
      expect(await bare('dictation_start')).toEqual({
        ok: false,
        error: 'dictation_unavailable',
      })
      expect(await bare('dictation_permission', { request: true })).toEqual({
        ok: false,
        error: 'dictation_unavailable',
      })
      expect(await bare('dictation_cancel')).toEqual({ ok: true, value: null })

      const seen: string[] = []
      const invoke = createCommandSurface(dataDir, {
        dictation: {
          status: () => ({ available: true, label: 'on-device dictation' }),
          permission: async (request) => {
            seen.push(`permission:${request}`)
            return 'granted'
          },
          start: async () => ({ text: 'dictated' }),
          cancel: () => void seen.push('cancel'),
        },
      })
      expect(await invoke('dictation_permission', { request: true })).toEqual({
        ok: true,
        value: 'granted',
      })
      // Only an explicit `true` asks; anything else just reads.
      await invoke('dictation_permission', { request: 'yes' })
      expect(await invoke('dictation_start')).toEqual({
        ok: true,
        value: { text: 'dictated' },
      })
      await invoke('dictation_cancel')
      expect(seen).toEqual(['permission:true', 'permission:false', 'cancel'])
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})

describe('desktop dictation over the Apple-native helper protocol', () => {
  test('partials replace live text and never leak into the final result', async () => {
    // The Apple-native helper streams revisions; the finished text is the `final` event.
    const { spawn } = scripted([
      '{"event":"listening","engine":"analyzer","locale":"en-US"}',
      '{"event":"partial","text":"Helo"}',
      '{"event":"partial","text":"Hello wor"}',
      '{"event":"final","text":"Hello world"}',
    ])
    const partials: string[] = []
    await withHelper(async (helperPath) => {
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        onPartial: (text) => partials.push(text),
        spawn,
      })
      await expect(dictation.start()).resolves.toEqual({ text: 'Hello world' })
    })
    expect(partials).toEqual(['Helo', 'Hello wor'])
  })

  test('capabilities reads the status event and degrades to undefined without a helper', async () => {
    const { spawn } = scripted([
      '{"event":"status","locale":"de-DE","analyzer":"needsAssetInstall","legacy":"available","recommendedEngine":"legacy","assetStatus":"notInstalled","canInstall":true}',
    ])
    await withHelper(async (helperPath) => {
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => 'de-DE',
        spawn,
      })
      await expect(dictation.capabilities()).resolves.toEqual({
        locale: 'de-DE',
        analyzer: 'needsAssetInstall',
        legacy: 'available',
        recommendedEngine: 'legacy',
        assetStatus: 'notInstalled',
        canInstall: true,
      })
    })
    const absent = createDictation({
      platform: 'linux',
      helperPath: undefined,
      locale: () => undefined,
    })
    await expect(absent.capabilities()).resolves.toBeUndefined()
  })

  test('capabilities tolerates a helper that predates --status', async () => {
    // A legacy helper answers an unknown argument with usage text on stderr and no events.
    const { spawn } = scripted(['{"event":"permission","state":"granted"}'])
    await withHelper(async (helperPath) => {
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        spawn,
      })
      await expect(dictation.capabilities()).resolves.toBeUndefined()
    })
  })

  test('the Apple-native error codes survive, while unknown codes still degrade to failed', async () => {
    for (const code of [
      'assets_missing',
      'assets_install_failed',
      'assets_locale_limit',
      'busy',
      'insufficient_storage',
    ]) {
      const { spawn } = scripted([`{"event":"error","code":"${code}"}`])
      await withHelper(async (helperPath) => {
        const dictation = createDictation({
          platform: 'darwin',
          helperPath,
          locale: () => undefined,
          spawn,
        })
        await expect(dictation.start()).rejects.toThrow(`dictation_${code}`)
      })
    }
    // A code this shell has never heard of keeps the pre-existing contract.
    const { spawn } = scripted(['{"event":"error","code":"some_future_code"}'])
    await withHelper(async (helperPath) => {
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        spawn,
      })
      await expect(dictation.start()).rejects.toThrow('dictation_failed')
    })
  })

  test('an oversized helper line is dropped rather than buffered', async () => {
    const huge = `{"event":"partial","text":"${'x'.repeat(1_000_001)}"}`
    const { spawn } = scripted([huge, '{"event":"final","text":"ok"}'])
    await withHelper(async (helperPath) => {
      const partials: string[] = []
      const dictation = createDictation({
        platform: 'darwin',
        helperPath,
        locale: () => undefined,
        onPartial: (text) => partials.push(text),
        spawn,
      })
      await expect(dictation.start()).resolves.toEqual({ text: 'ok' })
      expect(partials).toEqual([])
    })
  })
})
