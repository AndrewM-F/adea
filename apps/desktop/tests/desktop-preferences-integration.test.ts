import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDesktopSettingsProvider } from '../../web/src/lib/desktop-platform-services'
import { createCommandSurface } from '../shell/src/commands'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'
import { createChannelGateway } from '../shell/src/dev-runtime/channel/server'
import { readWindowOpacityChoice } from '../shell/src/window-opacity'

test('desktop preferences preserve the latest surface and settings through the HTTP bridge', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'adea-preferences-integration-'))
  let gateway!: ReturnType<typeof createChannelGateway>
  let server: Bun.Server | undefined
  let releaseFirst: (() => void) | undefined
  let releaseLate: (() => void) | undefined
  let lateFinishedPromise: Promise<void> | undefined
  let lateWasStarted = false
  const operations: Promise<unknown>[] = []
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request, bunServer) =>
        gateway.handle(request, (req, data) => bunServer.upgrade(req, { data })),
      websocket: {
        open: (socket) => gateway.websockets.open(socket),
        message: (socket, message) => gateway.websockets.message(socket, message),
        close: (socket) => gateway.websockets.close(socket),
      },
    })
    const shellHost = `127.0.0.1:${server.port}`
    const shellOrigin = `http://${shellHost}`
    const authority = createChannelAuthority({ shellHost, shellOrigin })
    gateway = createChannelGateway({
      authority,
      invoke: createCommandSurface(dataDir),
      shellOrigin,
    })
    const window: Record<string, unknown> = { __ADEA_LAUNCH_BOOTSTRAP__: gateway.bootstrapToken() }
    new Function('window', 'EventSource', gateway.bridgeScript())(window, undefined)
    const bridge = window.__adeaDesktop as {
      invoke(command: string, args?: Record<string, unknown>): Promise<unknown>
    }
    let firstStarted!: () => void
    const blocked = new Promise<void>((resolve) => (releaseFirst = resolve))
    const started = new Promise<void>((resolve) => (firstStarted = resolve))
    let writes = 0
    const provider = createDesktopSettingsProvider(async (command, args) => {
      if (command === 'desktop_preferences_compare_save' && ++writes === 1) {
        firstStarted()
        await blocked
      }
      return bridge.invoke(command, args)
    })
    await provider.load()
    const first = provider.updateWindowOpacity('opaque')
    operations.push(first)
    await Promise.race([
      started,
      first.then(() => {
        throw new Error('First write finished without reaching the gate')
      }),
    ])
    const second = provider.updateWindowOpacity('glassy')
    const settings = provider.update!({ notifyErrors: false })
    operations.push(second, settings)
    expect(writes).toBe(1)
    releaseFirst?.()
    await Promise.all([first, second, settings])

    const reloaded = await provider.load()
    expect(reloaded.windowOpacity).toBe('glassy')
    expect(reloaded.notifyErrors).toBe(false)
    expect(readWindowOpacityChoice(join(dataDir, 'desktop-state', 'preferences.json'))).toBe(
      'glassy'
    )
    expect(writes).toBe(3)

    // Delay an older request before it reaches the real bridge. The fence must
    // reject it after a newer save has committed.
    let lateStarted!: () => void
    let lateFinished!: () => void
    const lateGate = new Promise<void>((resolve) => (releaseLate = resolve))
    const lateStartedPromise = new Promise<void>((resolve) => (lateStarted = resolve))
    lateFinishedPromise = new Promise<void>((resolve) => (lateFinished = resolve))
    let delay = true
    const fenced = createDesktopSettingsProvider(
      async (command, args) => {
        if (command === 'desktop_preferences_compare_save' && delay) {
          delay = false
          lateWasStarted = true
          lateStarted()
          await lateGate
          try {
            return await bridge.invoke(command, args)
          } finally {
            lateFinished()
          }
        }
        return bridge.invoke(command, args)
      },
      { timeoutMs: 100 }
    )
    const old = fenced.updateWindowOpacity('opaque')
    operations.push(old)
    await Promise.race([
      lateStartedPromise,
      old.then(() => {
        throw new Error('Late request did not reach the gate')
      }),
    ])
    await expect(old).rejects.toMatchObject({ name: 'PreferenceSaveOutcomeUnknown' })
    await fenced.updateWindowOpacity('glassy')
    releaseLate?.()
    await lateFinishedPromise
    expect((await fenced.load()).windowOpacity).toBe('glassy')
    expect(readWindowOpacityChoice(join(dataDir, 'desktop-state', 'preferences.json'))).toBe(
      'glassy'
    )
    // The shell offers no unversioned write: the old command is gone.
    await expect(
      bridge.invoke('desktop_preferences_save', { preferences: { windowOpacity: 'opaque' } })
    ).rejects.toThrow('unknown command: desktop_preferences_save')
    expect((await fenced.load()).windowOpacity).toBe('glassy')
    expect(readWindowOpacityChoice(join(dataDir, 'desktop-state', 'preferences.json'))).toBe(
      'glassy'
    )
  } finally {
    releaseFirst?.()
    releaseLate?.()
    await Promise.allSettled(operations)
    if (lateWasStarted) await lateFinishedPromise
    server?.stop(true)
    rmSync(dataDir, { force: true, recursive: true })
  }
})
