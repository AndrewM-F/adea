import { describe, expect, jest, test } from 'bun:test'
import { defaultAgentNotificationChoices } from '@adea-ai/types/notification-preferences'
import { defaultWorkspacePreferences } from '@adea-ai/workspace-ui/platform'
import { PreferenceSaveOutcomeUnknown } from '@adea-ai/workspace-ui/preferences'
import { createDesktopSettingsProvider } from '../src/lib/desktop-platform-services'
import {
  createWindowOpacityMirror,
  type DesktopPreferencesRequest,
} from '../src/lib/desktop-preferences-fenced'
import { createDesktopPreferencesBridgeFixture } from './desktop-preferences-bridge-fixture'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}

/** Moves the fake clock when the test runs on one, and waits on the real clock otherwise. */
async function pause(ms: number): Promise<void> {
  if (jest.isFakeTimers()) await jest.advanceTimersByTimeAsync(ms)
  else await new Promise((resolve) => setTimeout(resolve, ms))
}

/** Runs a test on a fake clock, so its retry delays pass only when `pause` moves it. */
const onFakeClock = (run: () => Promise<void>) => async () => {
  jest.useFakeTimers()
  try {
    await run()
  } finally {
    jest.useRealTimers()
  }
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Expected mirror state was not reached')
    await pause(5)
  }
}

function shell(initial: unknown = null) {
  const fixture = createDesktopPreferencesBridgeFixture({ initialPreferences: initial })
  const calls: string[] = []
  const request: DesktopPreferencesRequest = async (command, args) => {
    calls.push(command)
    return fixture.invoke(command, args)
  }
  return { request, calls, value: fixture.value }
}

describe('desktop workspace preferences boundary', () => {
  test('retries a transient surface failure through the fenced provider', async () => {
    const service = shell()
    let failed = false
    const provider = createDesktopSettingsProvider(async (command, args) => {
      if (command === 'desktop_preferences_snapshot' && !failed) {
        failed = true
        throw new Error('temporarily unavailable')
      }
      return service.request(command, args)
    })
    const mirror = createWindowOpacityMirror(provider.updateWindowOpacity, 1, provider.whenSettled)
    mirror('glassy')
    await waitFor(
      () => (service.value() as { windowOpacity?: string } | null)?.windowOpacity === 'glassy'
    )
    expect(failed).toBe(true)
  })

  test(
    'does not retry a surface superseded while its write was in flight',
    onFakeClock(async () => {
      const release = deferred<void>()
      const calls: string[] = []
      const mirror = createWindowOpacityMirror(async (surface) => {
        calls.push(surface)
        if (surface === 'glassy') {
          await release.promise
          throw new Error('offline')
        }
      }, 1)
      mirror('glassy')
      mirror('opaque')
      release.resolve()
      await pause(20)
      expect(calls).toEqual(['glassy', 'opaque'])
    })
  )

  test(
    'cancels a scheduled retry when a newer surface is chosen',
    onFakeClock(async () => {
      const calls: string[] = []
      const mirror = createWindowOpacityMirror(async (surface) => {
        calls.push(surface)
        if (surface === 'glassy') throw new Error('offline')
      }, 50)
      mirror('glassy')
      await Promise.resolve()
      mirror('opaque')
      await pause(70)
      expect(calls).toEqual(['glassy', 'opaque'])
    })
  )

  test(
    'waits for pending recovery before starting its bounded retry',
    onFakeClock(async () => {
      const recovery = deferred<void>()
      let attempts = 0
      const mirror = createWindowOpacityMirror(
        async () => {
          attempts++
          if (attempts === 1) throw new Error('unconfirmed')
        },
        1,
        () => recovery.promise
      )
      mirror('glassy')
      await pause(10)
      expect(attempts).toBe(1)
      recovery.resolve()
      await waitFor(() => attempts === 2)
    })
  )

  test(
    'fences a timed-out surface write before its retry',
    onFakeClock(async () => {
      const service = shell()
      const release = deferred<void>()
      const releaseFence = deferred<void>()
      const calls: string[] = []
      let first = true
      const provider = createDesktopSettingsProvider(
        async (command, args) => {
          calls.push(command)
          if (command === 'desktop_preferences_compare_save' && first) {
            first = false
            await release.promise
          }
          if (command === 'desktop_preferences_fence') await releaseFence.promise
          return service.request(command, args)
        },
        { timeoutMs: 40 }
      )
      const mirror = createWindowOpacityMirror(
        provider.updateWindowOpacity,
        1,
        provider.whenSettled
      )
      mirror('glassy')
      await waitFor(() => calls.includes('desktop_preferences_fence'))
      // Keep recovery pending past the retry delay. The retry must wait instead
      // of consuming its own request timeout behind the fence.
      await pause(10)
      expect(calls.filter((call) => call === 'desktop_preferences_compare_save')).toHaveLength(1)
      releaseFence.resolve()
      await waitFor(
        () => (service.value() as { windowOpacity?: string } | null)?.windowOpacity === 'glassy'
      )
      const writes = calls.flatMap((call, index) =>
        call === 'desktop_preferences_compare_save' ? [index] : []
      )
      expect(writes).toHaveLength(2)
      expect(writes[0]!).toBeLessThan(calls.indexOf('desktop_preferences_fence'))
      expect(calls.indexOf('desktop_preferences_fence')).toBeLessThan(writes[1]!)
      release.resolve()
      await pause(0)
      expect(service.value()).toMatchObject({ windowOpacity: 'glassy' })
    })
  )

  test(
    'stops after one retry when the surface mirror stays unavailable',
    onFakeClock(async () => {
      let attempts = 0
      const mirror = createWindowOpacityMirror(async () => {
        attempts++
        throw new Error('offline')
      }, 1)
      mirror('glassy')
      await waitFor(() => attempts === 2)
      await pause(20)
      expect(attempts).toBe(2)
    })
  )

  test(
    'reports an exhausted mirror and lets the user retry once',
    onFakeClock(async () => {
      let online = false
      let attempts = 0
      let retry: (() => void) | undefined
      const mirror = createWindowOpacityMirror(
        async () => {
          attempts++
          if (!online) throw new Error('offline')
        },
        1,
        () => Promise.resolve(),
        (_surface, again) => {
          retry = again
        }
      )
      mirror('glassy')
      await waitFor(() => retry !== undefined)
      expect(attempts).toBe(2)
      online = true
      retry!()
      retry!()
      await waitFor(() => attempts === 3)
      await pause(10)
      expect(attempts).toBe(3)
    })
  )

  test(
    'an old failure action cannot replay a newer surface choice',
    onFakeClock(async () => {
      const calls: string[] = []
      let retry: (() => void) | undefined
      const mirror = createWindowOpacityMirror(
        async (surface) => {
          calls.push(surface)
          if (surface === 'glassy') throw new Error('offline')
        },
        1,
        () => Promise.resolve(),
        (_surface, again) => {
          retry = again
        }
      )
      mirror('glassy')
      await waitFor(() => retry !== undefined)
      mirror('opaque')
      retry!()
      await pause(10)
      expect(calls).toEqual(['glassy', 'glassy', 'opaque'])
    })
  )

  test('a later settings save retains the surface after mirror retries are exhausted', async () => {
    const service = shell()
    let online = false
    let attempts = 0
    const provider = createDesktopSettingsProvider(async (command, args) => {
      if (!online) {
        attempts++
        throw new Error('offline')
      }
      return service.request(command, args)
    })
    const mirror = createWindowOpacityMirror(provider.updateWindowOpacity, 1, provider.whenSettled)
    mirror('glassy')
    await waitFor(() => attempts === 2)
    online = true
    await provider.update!({ notifyErrors: false })
    expect(service.value()).toMatchObject({ windowOpacity: 'glassy', notifyErrors: false })
  })

  test('a save for one agent keeps what another window chose for another', async () => {
    const service = shell()
    const [first, second] = [1, 2].map(() => createDesktopSettingsProvider(service.request))
    const choices = { ...defaultAgentNotificationChoices, finished: true }
    await first!.update!({ agentNotifications: { 'agent-1': choices } })
    await second!.update!({ agentNotifications: { 'agent-2': choices } })
    expect(service.value()).toMatchObject({
      agentNotifications: { 'agent-1': choices, 'agent-2': choices },
    })
  })

  test('normalizes missing and malformed preferences from valid snapshots', async () => {
    for (const value of [null, undefined, false, 'invalid']) {
      const provider = createDesktopSettingsProvider(shell(value).request)
      expect(await provider.load()).toEqual(defaultWorkspacePreferences)
    }
    const provider = createDesktopSettingsProvider(
      shell({
        appIcon: 'violet',
        dictationLocale: ' es-PR ',
        notifyApprovals: false,
        notifyFinished: 'yes',
        privateNotificationPreviews: true,
        windowOpacity: 'glassy',
        unknown: 'discard',
      }).request
    )
    expect(await provider.load()).toEqual({
      appIcon: 'violet',
      dictationLocale: 'es-PR',
      notifyFinished: true,
      notifyApprovals: false,
      notifyInput: true,
      notifyErrors: true,
      notificationSound: true,
      completionSound: 'chime',
      quietHours: { enabled: false, from: '22:00', to: '07:00', timeZone: '' },
      agentNotifications: {},
      windowOpacity: 'glassy',
      windowTransparency: null,
      windowGlass: null,
      worktrees: 'auto',
      executionMode: null,
      resumeAfterLimitReset: false,
      worktreeCopyEnv: true,
      worktreeLocation: 'project',
      worktreeFolder: '',
      sandboxSource: 'clone',
      sandboxHarnesses: ['claude-code', 'codex'],
      version: 1,
    })
  })

  test('saves normalized settings and keeps the newest surface across stale snapshots', async () => {
    const service = shell()
    const provider = createDesktopSettingsProvider(service.request)
    const stale = await provider.load()
    const first = provider.updateWindowOpacity('glassy')
    const second = provider.updateWindowOpacity('opaque')
    const settings = provider.save({ ...stale, dictationLocale: ' es-PR ', notifyErrors: false })
    await Promise.all([first, second, settings])
    expect(service.value()).toMatchObject({
      windowOpacity: 'opaque',
      dictationLocale: 'es-PR',
      notifyErrors: false,
    })
  })

  test('keeps the newest Transparent strength across a stale settings save', async () => {
    const service = shell()
    const provider = createDesktopSettingsProvider(service.request)
    const stale = await provider.load()
    const strength = provider.updateWindowTransparency(0.8)
    const settings = provider.save({ ...stale, notifyErrors: false })
    await Promise.all([strength, settings])
    expect(service.value()).toMatchObject({ windowTransparency: 0.8, notifyErrors: false })
    await provider.updateWindowTransparency(null)
    expect(service.value()).toMatchObject({ windowTransparency: null })
    await provider.updateWindowGlass(0.6)
    expect(service.value()).toMatchObject({ windowTransparency: null, windowGlass: 0.6 })
  })

  test("a saved surface does not undo another window's later pick", async () => {
    const service = shell()
    const first = createDesktopSettingsProvider(service.request)
    const second = createDesktopSettingsProvider(service.request)
    await first.updateWindowOpacity('glassy')
    await first.updateWindowTransparency(0.81234)
    await first.updateWindowGlass(0.6)
    await second.updateWindowOpacity('opaque')
    await second.updateWindowTransparency(0.7)
    await second.updateWindowGlass(null)
    const saved = await first.update!({ notifyErrors: false })
    const kept = { windowOpacity: 'opaque', windowTransparency: 0.7, windowGlass: null }
    expect(service.value()).toMatchObject({ ...kept, notifyErrors: false })
    expect(saved).toMatchObject(kept)
  })

  test('rejects a read failure without claiming a save', async () => {
    const error = new Error('unavailable')
    const provider = createDesktopSettingsProvider(async () => {
      throw error
    })
    await expect(provider.save(defaultWorkspacePreferences)).rejects.toBe(error)
    await expect(provider.load()).rejects.toBe(error)
  })

  test('retries a revision conflict before reporting a successful save', async () => {
    const service = shell()
    let conflict = true
    const provider = createDesktopSettingsProvider(async (command, args) => {
      if (command === 'desktop_preferences_compare_save' && conflict) {
        conflict = false
        await service.request('desktop_preferences_fence')
      }
      return service.request(command, args)
    })
    const next = { ...defaultWorkspacePreferences, notifyErrors: false }
    expect(await provider.save(next)).toEqual(next)
    expect(service.value()).toEqual(next)
    expect(
      service.calls.filter((call) => call === 'desktop_preferences_compare_save')
    ).toHaveLength(2)
  })

  test('merges a settings patch without overwriting unrelated changes', async () => {
    const service = shell()
    const provider = createDesktopSettingsProvider(service.request)
    const stale = await provider.load()
    const current = (await service.request('desktop_preferences_snapshot')) as { revision: string }
    await service.request('desktop_preferences_compare_save', {
      revision: current.revision,
      preferences: { ...stale, notifyErrors: false },
    })
    const saved = await provider.update!({ notifyInput: false })
    expect(saved.notifyErrors).toBe(false)
    expect(saved.notifyInput).toBe(false)
    expect(service.value()).toEqual(saved)
  })

  test('writes back the settings a newer version saved', async () => {
    const service = shell({ notifyErrors: true, laterSetting: { kept: true } })
    const provider = createDesktopSettingsProvider(service.request)
    expect(await provider.update!({ notifyErrors: false })).not.toHaveProperty('laterSetting')
    expect(service.value()).toMatchObject({ notifyErrors: false, laterSetting: { kept: true } })
  })

  test('keeps a choice only a newer version knows until another one is made here', async () => {
    const service = shell({ notifyErrors: true, sandboxSource: 'later-source' })
    const provider = createDesktopSettingsProvider(service.request)
    expect((await provider.update!({ notifyErrors: false })).sandboxSource).toBe('clone')
    expect(service.value()).toMatchObject({ notifyErrors: false, sandboxSource: 'later-source' })
    await provider.update!({ sandboxSource: 'folder' })
    expect(service.value()).toMatchObject({ sandboxSource: 'folder' })
  })

  test('rebases a settings patch after another write wins the revision', async () => {
    const service = shell()
    let conflict = true
    const provider = createDesktopSettingsProvider(async (command, args) => {
      if (command === 'desktop_preferences_compare_save' && conflict) {
        conflict = false
        await service.request('desktop_preferences_compare_save', {
          revision: args!.revision,
          preferences: { ...defaultWorkspacePreferences, notifyErrors: false },
        })
      }
      return service.request(command, args)
    })
    const saved = await provider.update!({ notifyInput: false })
    expect(saved.notifyErrors).toBe(false)
    expect(saved.notifyInput).toBe(false)
  })

  test('a timeout before dispatch is a definite failure and never starts a write later', async () => {
    const service = shell()
    const release = deferred<void>()
    const entered = deferred<void>()
    const provider = createDesktopSettingsProvider(
      async (command, args) => {
        if (command === 'desktop_preferences_snapshot') {
          entered.resolve()
          await release.promise
        }
        return service.request(command, args)
      },
      { timeoutMs: 40 }
    )
    const save = provider.save(defaultWorkspacePreferences)
    await entered.promise
    const error = await save.catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    release.resolve()
    await pause(0)
    expect(service.calls).not.toContain('desktop_preferences_compare_save')
  })

  test('a save that expires behind a stalled read never writes after the read returns', async () => {
    const service = shell()
    const release = deferred<void>()
    const entered = deferred<void>()
    const provider = createDesktopSettingsProvider(
      async (command, args) => {
        if (command === 'desktop_preferences_snapshot') {
          entered.resolve()
          await release.promise
        }
        return service.request(command, args)
      },
      { timeoutMs: 40 }
    )
    const read = provider.load()
    await entered.promise
    const save = provider.save(defaultWorkspacePreferences)
    const saveResult = save.catch((caught: unknown) => caught)
    await expect(read).rejects.toThrow('timed out')
    const error = await saveResult
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    release.resolve()
    await pause(0)
    expect(service.calls).not.toContain('desktop_preferences_compare_save')
  })

  test('fences a timed-out write before admitting a newer save', async () => {
    const service = shell()
    const entered = deferred<void>()
    const release = deferred<void>()
    let first = true
    const request: DesktopPreferencesRequest = async (command, args) => {
      if (command === 'desktop_preferences_compare_save' && first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return service.request(command, args)
    }
    const provider = createDesktopSettingsProvider(request, { timeoutMs: 40 })
    const old = provider.save({ ...defaultWorkspacePreferences, notifyErrors: false })
    await entered.promise
    await expect(old).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    const next = { ...defaultWorkspacePreferences, notifyInput: false }
    expect(await provider.save(next)).toEqual(next)
    release.resolve()
    await pause(0)
    expect(service.value()).toEqual(next)
    expect(service.calls).toContain('desktop_preferences_fence')
  })

  test('reconciles when a timed-out write committed but its response was delayed', async () => {
    const service = shell()
    const entered = deferred<void>()
    const release = deferred<void>()
    let first = true
    const request: DesktopPreferencesRequest = async (command, args) => {
      const result = await service.request(command, args)
      if (command === 'desktop_preferences_compare_save' && first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return result
    }
    const provider = createDesktopSettingsProvider(request, { timeoutMs: 40 })
    const old = provider.save({ ...defaultWorkspacePreferences, notifyErrors: false })
    await entered.promise
    await expect(old).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    const next = { ...defaultWorkspacePreferences, notifyInput: false }
    expect(await provider.save(next)).toEqual(next)
    release.resolve()
    await pause(0)
    expect(service.value()).toEqual(next)
  })

  test('blocks writes when a fence cannot be acknowledged', async () => {
    const service = shell()
    const entered = deferred<void>()
    const release = deferred<void>()
    const request: DesktopPreferencesRequest = async (command, args) => {
      if (command === 'desktop_preferences_fence') throw new Error('offline')
      if (command === 'desktop_preferences_compare_save') {
        entered.resolve()
        await release.promise
      }
      return service.request(command, args)
    }
    const provider = createDesktopSettingsProvider(request, { timeoutMs: 40 })
    const old = provider.save(defaultWorkspacePreferences)
    await entered.promise
    await expect(old).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    const queuedError = await provider
      .save({ ...defaultWorkspacePreferences, notifyInput: false })
      .catch((error: unknown) => error)
    expect(queuedError).toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    release.resolve()
    await pause(0)
    expect(
      service.calls.filter((call) => call === 'desktop_preferences_compare_save')
    ).toHaveLength(1)
  })

  test('retries fencing after connectivity returns before allowing another save', async () => {
    const service = shell()
    const entered = deferred<void>()
    const release = deferred<void>()
    let online = false
    let first = true
    const request: DesktopPreferencesRequest = async (command, args) => {
      if (command === 'desktop_preferences_fence' && !online) throw new Error('offline')
      if (command === 'desktop_preferences_compare_save' && first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return service.request(command, args)
    }
    const provider = createDesktopSettingsProvider(request, { timeoutMs: 40 })
    const old = provider.save(defaultWorkspacePreferences)
    await entered.promise
    await expect(old).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    await expect(provider.load()).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    online = true
    const next = { ...defaultWorkspacePreferences, notifyInput: false }
    expect(await provider.save(next)).toEqual(next)
    release.resolve()
    await pause(0)
    expect(service.value()).toEqual(next)
  })

  test('a late fence response cannot let an older write overwrite a newer save', async () => {
    const service = shell()
    const writeEntered = deferred<void>()
    const releaseWrite = deferred<void>()
    const releaseFence = deferred<void>()
    let firstWrite = true
    let firstFence = true
    const request: DesktopPreferencesRequest = async (command, args) => {
      if (command === 'desktop_preferences_compare_save' && firstWrite) {
        firstWrite = false
        writeEntered.resolve()
        await releaseWrite.promise
      }
      if (command === 'desktop_preferences_fence' && firstFence) {
        firstFence = false
        await releaseFence.promise
      }
      return service.request(command, args)
    }
    const provider = createDesktopSettingsProvider(request, { timeoutMs: 40 })
    const old = provider.save(defaultWorkspacePreferences)
    await writeEntered.promise
    await expect(old).rejects.toBeInstanceOf(PreferenceSaveOutcomeUnknown)
    await expect(provider.load()).rejects.toThrow('timed out')
    const next = { ...defaultWorkspacePreferences, notifyInput: false }
    expect(await provider.save(next)).toEqual(next)
    releaseFence.resolve()
    releaseWrite.resolve()
    await pause(0)
    expect(service.value()).toEqual(next)
  })
})
