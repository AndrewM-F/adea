// Pop-out windows (adea#404): the window registry, restore and display clamping, and each pop-out's
// own single-use bootstrap and channel at the M10 gate.
import { describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { whileUnreadable } from './fs-faults'
import {
  appWindowIdOf,
  appWindowUrl,
  clampAppWindowFrame,
  createAppWindows,
  mainWindowFrame,
  MAX_APP_WINDOWS,
  parseAppWindowTarget,
  type AppWindowConstruct,
  type AppWindowFrame,
  type DisplayArea,
} from '../shell/src/app-windows'
import {
  bringWindowForward,
  electrobunDisplays,
  electrobunGlobalShortcuts,
} from '../shell/src/app-window-native'
import { createChannelAuthority } from '../shell/src/dev-runtime/channel/authority'

const ORIGIN = 'http://127.0.0.1:4789'
const PROJECT = 'proj_1'
const SESSION = '00000000-0000-4000-8000-0000000000aa'

function handshake(bootstrap: string) {
  return {
    schemaVersion: 1,
    method: 'dev.runtime.handshake.v1',
    requestId: randomUUID(),
    bootstrap,
    supportedProtocolVersions: ['1'],
    nonce: Buffer.from(randomUUID()).toString('base64url'),
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30_000).toISOString(),
  }
}

function harness(options: { displays?: readonly DisplayArea[]; workspace?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'adea-app-windows-'))
  const stateFile = join(dir, 'app-windows.json')
  const events: string[] = []
  const constructed: Parameters<AppWindowConstruct>[0][] = []
  let workspace: string | undefined = options.workspace ?? 'ws_1'
  let next = 0
  const make = () =>
    createAppWindows({
      shellOrigin: ORIGIN,
      stateFile,
      displays: () => options.displays,
      workspaceId: () => workspace,
      frameWriteDelayMs: 0,
      randomId: () => `win${(next += 1)}`,
      onClosed: (id) => events.push(`closed:${id}`),
      construct: (request) => {
        constructed.push(request)
        return {
          activate: () => events.push(`activate:${request.id}`),
          close: () => events.push(`close:${request.id}`),
          reload: (url) => events.push(`reload:${url}`),
        }
      },
    })
  return {
    dir,
    stateFile,
    events,
    constructed,
    make,
    setWorkspace: (value: string | undefined) => {
      workspace = value
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('pop-out targets', () => {
  test('accepts a project or a session and refuses anything else', () => {
    expect(parseAppWindowTarget({ kind: 'project', projectId: PROJECT, title: 'Adea' })).toEqual({
      kind: 'project',
      projectId: PROJECT,
      title: 'Adea',
    })
    expect(
      parseAppWindowTarget({ kind: 'session', projectId: PROJECT, sessionId: SESSION, title: '' })
    ).toEqual({ kind: 'session', projectId: PROJECT, sessionId: SESSION, title: 'Session' })
    for (const bad of [
      null,
      { kind: 'browser', projectId: PROJECT },
      { kind: 'project', projectId: '../etc' },
      { kind: 'session', projectId: PROJECT },
      { kind: 'project', projectId: PROJECT, sessionId: SESSION },
    ])
      expect(() => parseAppWindowTarget(bad)).toThrow('app_window_invalid')
  })

  test('titles are plain bounded text', () => {
    const target = parseAppWindowTarget({
      kind: 'project',
      projectId: PROJECT,
      title: `a\u0000b\n${'x'.repeat(300)}`,
    })
    expect(target.title).not.toMatch(/\p{Cc}/u)
    expect(target.title.length).toBe(120)
  })

  test('the address is the app origin with the Dev deep link and the window id', () => {
    const url = appWindowUrl(ORIGIN, 'win1', {
      kind: 'session',
      projectId: PROJECT,
      sessionId: SESSION,
      title: 'S',
    })
    expect(url.startsWith(`${ORIGIN}/?`)).toBe(true)
    const params = new URL(url).searchParams
    expect(params.get('view')).toBe('dev')
    expect(params.get('devProject')).toBe(PROJECT)
    expect(params.get('devSession')).toBe(SESSION)
    expect(appWindowIdOf(url)).toBe('win1')
    expect(appWindowIdOf(`${ORIGIN}/?adeaWindow=../x`)).toBeUndefined()
    expect(appWindowIdOf(`${ORIGIN}/`)).toBeUndefined()
  })
})

describe('frames across displays', () => {
  const fallback = { x: 160, y: 120, width: 1100, height: 760 }
  const laptop: DisplayArea = { x: 0, y: 0, width: 1440, height: 900, primary: true }
  const external: DisplayArea = { x: 1440, y: 0, width: 2560, height: 1440 }

  test('keeps a frame that is still on a connected display', () => {
    const frame = { x: 1600, y: 100, width: 1200, height: 800 }
    expect(clampAppWindowFrame(frame, [laptop, external], fallback)).toEqual(frame)
  })

  test('moves a frame from a disconnected display onto the primary one, shrunk to fit', () => {
    const frame = { x: 1600, y: 100, width: 2000, height: 1200 }
    const clamped = clampAppWindowFrame(frame, [laptop], fallback)
    expect(clamped.width).toBe(1440)
    expect(clamped.height).toBe(900)
    expect(clamped.x).toBeGreaterThanOrEqual(0)
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(1440)
  })

  test('does not trust a remembered position without display information', () => {
    expect(
      clampAppWindowFrame({ x: 5000, y: 5000, width: 900, height: 700 }, undefined, fallback)
    ).toEqual(fallback)
    expect(
      clampAppWindowFrame({ x: Number.NaN, y: 0, width: 1, height: 1 }, [laptop], fallback)
    ).toEqual(fallback)
  })

  // 1366x768, and 1920x1080 at 150%, both with a taskbar.
  for (const small of [
    { x: 0, y: 0, width: 1366, height: 728, primary: true },
    { x: 0, y: 0, width: 1280, height: 680, primary: true },
  ])
    test(`every new window fits a ${small.width}x${small.height} screen`, () => {
      const fits = (frame: AppWindowFrame) =>
        frame.x >= 0 &&
        frame.y >= 0 &&
        frame.x + frame.width <= small.width &&
        frame.y + frame.height <= small.height
      expect(fits(mainWindowFrame([small]))).toBe(true)
      const h = harness({ displays: [small] })
      const windows = h.make()
      for (let index = 0; index < 3; index++)
        windows.open({ kind: 'project', projectId: `proj_${index}`, title: 'App' })
      expect(h.constructed.map((request) => fits(request.frame))).toEqual([true, true, true])
      h.cleanup()
    })

  test('a screen with room keeps the usual place, and so does an unknown one', () => {
    const usual = { x: 120, y: 90, width: 1280, height: 840 }
    expect(mainWindowFrame([{ x: 0, y: 25, width: 1728, height: 1050, primary: true }])).toEqual(
      usual
    )
    expect(mainWindowFrame(undefined)).toEqual(usual)
  })

  test('reads Electrobun displays only when they have the expected shape', () => {
    expect(electrobunDisplays({})).toBeUndefined()
    expect(
      electrobunDisplays({
        Screen: {
          getAllDisplays: () => [
            { workArea: { x: 0, y: 25, width: 1440, height: 875 }, isPrimary: true },
            { bounds: { x: 1440, y: 0, width: 1920, height: 1080 } },
            { workArea: { x: 'a' } },
          ],
        },
      })
    ).toEqual([
      { x: 0, y: 25, width: 1440, height: 875, primary: true },
      { x: 1440, y: 0, width: 1920, height: 1080 },
    ])
  })

  test('reads Electrobun global shortcuts only when present; false means taken', () => {
    expect(electrobunGlobalShortcuts({})).toBeUndefined()
    const held = new Set<string>(['CommandOrControl+Shift+2'])
    const shortcuts = electrobunGlobalShortcuts({
      GlobalShortcut: {
        register: (accelerator: string) => !held.has(accelerator) && Boolean(held.add(accelerator)),
        unregister: (accelerator: string) => held.delete(accelerator),
      },
    })!
    expect(shortcuts.register('CommandOrControl+Shift+2', () => undefined)).toBe(false)
    expect(shortcuts.register('CommandOrControl+Alt+Shift+C', () => undefined)).toBe(true)
  })
})

describe('pop-out registry', () => {
  test('opens one window per target and brings an open one forward', () => {
    const h = harness()
    try {
      const windows = h.make()
      const target = { kind: 'session', projectId: PROJECT, sessionId: SESSION, title: 'Fix' }
      expect(windows.open(target)).toEqual({ windowId: 'win1', reused: false })
      expect(h.constructed[0]!.title).toBe('ADEA — Fix')
      expect(appWindowIdOf(h.constructed[0]!.url)).toBe('win1')
      expect(windows.open(target)).toEqual({ windowId: 'win1', reused: true })
      expect(h.events).toEqual(['activate:win1'])
      expect(windows.isOpen('win1')).toBe(true)
      expect(windows.isOpen('main')).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  test('caps the number of pop-outs and needs a workspace', () => {
    const h = harness()
    try {
      const windows = h.make()
      for (let index = 0; index < MAX_APP_WINDOWS; index += 1)
        windows.open({ kind: 'project', projectId: `p${index}`, title: 'P' })
      expect(() => windows.open({ kind: 'project', projectId: 'more', title: 'P' })).toThrow(
        'app_window_limit'
      )
      const empty = harness({ workspace: undefined })
      empty.setWorkspace(undefined)
      expect(() => empty.make().open({ kind: 'project', projectId: 'p', title: 'P' })).toThrow(
        'app_window_unavailable'
      )
      empty.cleanup()
    } finally {
      h.cleanup()
    }
  })

  test('a person closing a pop-out forgets it but remembers where it was', () => {
    const h = harness({ displays: [{ x: 0, y: 0, width: 3000, height: 2000, primary: true }] })
    try {
      const windows = h.make()
      const target = { kind: 'project', projectId: PROJECT, title: 'P' }
      windows.open(target)
      windows.recordFrame('win1', { x: 700, y: 300, width: 1000, height: 700 })
      windows.closed('win1')
      expect(h.events).toContain('closed:win1')
      const saved = JSON.parse(readFileSync(h.stateFile, 'utf8'))
      expect(saved.open).toEqual([])
      // Reopening the target puts it back where it was.
      const again = h.make()
      again.open(target)
      expect(h.constructed.at(-1)!.frame).toEqual({ x: 700, y: 300, width: 1000, height: 700 })
    } finally {
      h.cleanup()
    }
  })

  test('quitting keeps open pop-outs, and the next start in that workspace reopens them', () => {
    const h = harness({ displays: [{ x: 0, y: 0, width: 1440, height: 900, primary: true }] })
    try {
      const windows = h.make()
      windows.open({ kind: 'session', projectId: PROJECT, sessionId: SESSION, title: 'S' })
      // The external monitor it sat on is gone at the next start.
      windows.recordFrame('win1', { x: 2000, y: 100, width: 1200, height: 800 })
      windows.closeAllForQuit()
      // Electrobun reports the close of each window the quit closed.
      windows.closed('win1')
      expect(h.events).toContain('close:win1')
      // Another workspace at the next start reopens nothing of this one's.
      h.setWorkspace('ws_2')
      const elsewhere = h.make()
      expect(elsewhere.list()).toEqual([])
      h.setWorkspace('ws_1')
      const restored = h.make()
      expect(restored.restore()).toBe(1)
      const frame = h.constructed.at(-1)!.frame
      // Moved onto the laptop display and shrunk to fit it.
      expect(frame.x + frame.width).toBeLessThanOrEqual(1440)
      expect(frame.height).toBeLessThanOrEqual(900)
    } finally {
      h.cleanup()
    }
  })

  test('a start in another workspace keeps the windows remembered for this one', () => {
    const h = harness()
    try {
      const windows = h.make()
      windows.open({ kind: 'project', projectId: PROJECT, title: 'P' })
      windows.closeAllForQuit()
      for (const workspace of ['ws_2', undefined]) {
        h.setWorkspace(workspace)
        const elsewhere = h.make()
        expect(elsewhere.restore()).toBe(0)
        elsewhere.closeAllForQuit()
      }
      h.setWorkspace('ws_1')
      expect(h.make().restore()).toBe(1)
      // Opened by hand before any restore, the remembered copy does not open a second time.
      h.make().open({ kind: 'project', projectId: PROJECT, title: 'P' })
      expect(h.make().restore()).toBe(1)
    } finally {
      h.cleanup()
    }
  })

  test('saved windows that cannot be read, or that a newer Adea saved, are left as they are', async () => {
    const h = harness()
    try {
      const target = { kind: 'project', projectId: PROJECT, title: 'P' }
      h.make().open(target)
      const saved = readFileSync(h.stateFile, 'utf8')
      await whileUnreadable(h.stateFile, () => {
        const windows = h.make()
        expect(windows.restore()).toBe(0)
        windows.open({ ...target, projectId: 'other' })
      })
      expect(readFileSync(h.stateFile, 'utf8')).toBe(saved)

      const newer = JSON.stringify({ version: 2, open: [{ later: true }] })
      writeFileSync(h.stateFile, newer)
      const windows = h.make()
      expect(windows.restore()).toBe(0)
      windows.open(target)
      expect(readFileSync(h.stateFile, 'utf8')).toBe(newer)
    } finally {
      h.cleanup()
    }
  })

  test('a scope change reloads every pop-out at its own address', () => {
    const h = harness()
    try {
      const windows = h.make()
      windows.open({ kind: 'project', projectId: PROJECT, title: 'P' })
      windows.reloadAll()
      const reload = h.events.find((event) => event.startsWith('reload:'))!
      expect(appWindowIdOf(reload.slice('reload:'.length))).toBe('win1')
    } finally {
      h.cleanup()
    }
  })

  test('a malformed state file is ignored', () => {
    const h = harness()
    try {
      Bun.write(h.stateFile, '{not json')
      expect(h.make().restore()).toBe(0)
    } finally {
      h.cleanup()
    }
  })
})

describe('pop-out channels at the M10 gate', () => {
  const authority = () =>
    createChannelAuthority({ shellHost: '127.0.0.1:4789', shellOrigin: ORIGIN })

  test('two windows loading at once each get their own single-use bootstrap', () => {
    const gate = authority()
    const main = gate.issueLaunchBootstrap()
    const first = gate.issueWindowBootstrap('win1')
    const second = gate.issueWindowBootstrap('win2')
    expect(new Set([main, first, second]).size).toBe(3)
    const a = gate.handshake(handshake(second), { trusted: true })
    const b = gate.handshake(handshake(first), { trusted: true })
    const c = gate.handshake(handshake(main), { trusted: true })
    if (!a.ok || !b.ok || !c.ok) throw new Error('handshake failed')
    expect(gate.channelWindowId(a.channelId)).toBe('win2')
    expect(gate.channelWindowId(b.channelId)).toBe('win1')
    expect(gate.channelWindowId(c.channelId)).toBeUndefined()
    // Single use.
    expect(() => gate.handshake(handshake(first), { trusted: true })).toThrow('bootstrap')
  })

  test('an untrusted context cannot use a window bootstrap', () => {
    const gate = authority()
    const token = gate.issueWindowBootstrap('win1')
    expect(() => gate.handshake(handshake(token), { trusted: false })).toThrow('untrusted')
    expect(gate.handshake(handshake(token), { trusted: true }).ok).toBe(true)
  })

  test("a window's reload supersedes its channel, and closing it revokes the rest", () => {
    const gate = authority()
    const first = gate.handshake(handshake(gate.issueWindowBootstrap('win1')), { trusted: true })
    const reload = gate.handshake(handshake(gate.issueWindowBootstrap('win1')), { trusted: true })
    const main = gate.handshake(handshake(gate.issueLaunchBootstrap()), { trusted: true })
    if (!first.ok || !reload.ok || !main.ok) throw new Error('handshake failed')
    expect(gate.activeChannelIds()).not.toContain(first.channelId)
    expect(gate.activeChannelIds()).toContain(reload.channelId)
    expect(gate.revokeWindowChannels('win1')).toBe(1)
    expect(gate.activeChannelIds()).toEqual([main.channelId])
  })

  test('a newer load of the same window replaces its unused bootstrap', () => {
    const gate = authority()
    const stale = gate.issueWindowBootstrap('win1')
    const fresh = gate.issueWindowBootstrap('win1')
    expect(() => gate.handshake(handshake(stale), { trusted: true })).toThrow('bootstrap')
    expect(gate.handshake(handshake(fresh), { trusted: true }).ok).toBe(true)
    expect(() => gate.issueWindowBootstrap('../main')).toThrow('invalid window id')
  })

  test("main-window reloads evict the main window's old channels before any pop-out's", () => {
    const gate = authority()
    const popOuts = Array.from({ length: MAX_APP_WINDOWS }, (_, index) => {
      const reply = gate.handshake(handshake(gate.issueWindowBootstrap(`win${index}`)), {
        trusted: true,
      })
      if (!reply.ok) throw new Error('handshake failed')
      return reply.channelId
    })
    for (let load = 0; load < 12; load += 1)
      expect(gate.handshake(handshake(gate.issueLaunchBootstrap()), { trusted: true }).ok).toBe(
        true
      )
    for (const channelId of popOuts) expect(gate.activeChannelIds()).toContain(channelId)
  })

  test('revoking every channel (a scope change) also drops unused window bootstraps', () => {
    const gate = authority()
    const token = gate.issueWindowBootstrap('win1')
    gate.revokeAllChannels()
    expect(() => gate.handshake(handshake(token), { trusted: true })).toThrow('bootstrap')
  })
})

test('a minimized window comes out of the Dock when ADEA is asked forward', () => {
  // Electrobun's macOS `activate` does nothing for a window that is not on screen.
  const calls: string[] = []
  let minimized = true
  const window = {
    isMinimized: () => minimized,
    unminimize: () => {
      calls.push('unminimize')
      minimized = false
    },
    activate: () => void (minimized || calls.push('activate')),
  }
  bringWindowForward(window)
  bringWindowForward(window)
  expect(calls).toEqual(['unminimize', 'activate', 'activate'])
  // An Electrobun without these still activates.
  bringWindowForward({ activate: () => void calls.push('plain') })
  expect(calls.at(-1)).toBe('plain')
})
