// The lane's own Chrome client and input path, hermetic: pipe records, the CDP connection, the
// launch argv, the pipe view against a scripted Chrome, the pane's input batches as CDP calls,
// the page agent's reports and the screencast frame checks.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createCdpConnection,
  createPipeRecordReader,
  createPipeWebView,
  laneBrowserEnvironment,
  laneChromeArgv,
  laneGpuArgv,
  PipeUnsupportedError,
  pipeHandoverError,
  printableKeyCode,
  windowFrameFrom,
  type PipeSpawn,
} from '../shell/src/dev-runtime/browser/chrome-pipe'
import {
  framePage,
  laneBrowserHost,
  laneFps,
  laneHostFactory,
  type BrowserWebView,
} from '../shell/src/dev-runtime/browser/engine'
import {
  laneBackground,
  laneCursor,
  parseLaneAgentReport,
  popupChoice,
} from '../shell/src/dev-runtime/browser/lane-agent'
import {
  cdpInputFor,
  INPUT_BATCH_EVENTS_MAX,
  macEditingCommands,
  parseLaneInputBatch,
  parseLaneInputEvent,
  reflectedInputSequence,
} from '../shell/src/dev-runtime/browser/lane-input'
import {
  frameAspectMatches,
  jpegPixelSize,
  pageSurface,
  SCREENCAST_FPS_MAX,
  screencastFpsFor,
} from '../shell/src/dev-runtime/browser/screencast'

const encoder = new TextEncoder()

describe('pipe records', () => {
  test('NUL-terminated records split across chunks are joined whole', () => {
    const records: string[] = []
    const read = createPipeRecordReader((text) => records.push(text))
    const bytes = encoder.encode('{"a":"é"}\0{"b":2}\0{"c"')
    // Split inside the two-byte é.
    read(bytes.subarray(0, 7))
    read(bytes.subarray(7))
    expect(records).toEqual(['{"a":"é"}', '{"b":2}'])
    read(encoder.encode(':3}\0'))
    expect(records.at(-1)).toBe('{"c":3}')
  })
})

describe('CDP connection', () => {
  test('replies resolve by id, errors reject, events reach their listeners with the session', async () => {
    const written: Record<string, unknown>[] = []
    const connection = createCdpConnection((text) => written.push(JSON.parse(text)))
    const first = connection.send('Page.enable', undefined, 'S1')
    const second = connection.send('Runtime.evaluate', { expression: '1' })
    expect(written).toEqual([
      { id: 1, method: 'Page.enable', sessionId: 'S1' },
      { id: 2, method: 'Runtime.evaluate', params: { expression: '1' } },
    ])
    const events: unknown[] = []
    const off = connection.on('Page.loadEventFired', (params, sessionId) =>
      events.push([params, sessionId])
    )
    connection.receive('{"id":2,"error":{"message":"nope","code":-32000}}')
    connection.receive('{"id":1,"result":{"ok":true}}')
    connection.receive('{"method":"Page.loadEventFired","params":{"t":1},"sessionId":"S1"}')
    connection.receive('not json')
    off()
    connection.receive('{"method":"Page.loadEventFired","params":{"t":2}}')
    expect(await first).toEqual({ ok: true })
    await expect(second).rejects.toThrow('nope')
    expect(events).toEqual([[{ t: 1 }, 'S1']])
  })

  test('closing rejects what is pending and refuses new calls', async () => {
    const connection = createCdpConnection(() => undefined)
    const pending = connection.send('Page.enable', undefined)
    connection.close('the browser process exited')
    await expect(pending).rejects.toThrow('the browser process exited')
    await expect(connection.send('Page.enable', undefined)).rejects.toThrow('exited')
    expect(connection.closed).toBe(true)
  })
})

describe('launch argv', () => {
  test('the GPU is asked for on macOS and Windows, not on Linux unless asked, never when refused', () => {
    expect(laneGpuArgv('darwin')).toEqual([
      '--enable-gpu',
      '--enable-gpu-rasterization',
      '--use-angle=metal',
    ])
    expect(laneGpuArgv('win32')).toContain('--use-angle=d3d11')
    expect(laneGpuArgv('linux')).toEqual([])
    expect(laneGpuArgv('linux', { ADEA_BROWSER_GPU: '1' })).toContain('--enable-gpu')
    expect(laneGpuArgv('darwin', { ADEA_BROWSER_GPU: '0' })).toEqual([])
  })

  test('the profile and pipe come first, Bun parity flags without --disable-gpu, the lane last', () => {
    const argv = laneChromeArgv({
      userDataDir: '/p',
      argv: ['--force-device-scale-factor=2'],
      platform: 'darwin',
      env: {},
    })
    expect(argv.slice(0, 3)).toEqual([
      '--user-data-dir=/p',
      '--remote-debugging-pipe',
      '--headless',
    ])
    expect(argv).toContain('--no-startup-window')
    expect(argv).not.toContain('--disable-gpu')
    expect(argv.at(-1)).toBe('--force-device-scale-factor=2')
  })

  test("a lane's browser never inherits the launcher flag variables, and its extensions are off", () => {
    const env = laneBrowserEnvironment({
      HOME: '/home/a',
      PATH: '/usr/bin',
      CHROMIUM_FLAGS: '--load-extension=/home/a/ext',
      CHROMIUM_USER_FLAGS: '--password-store=gnome-libsecret',
      CHROME_USER_FLAGS: '--ozone-platform=wayland',
      CHROME_FLAGS: '-x',
      GOOGLE_CHROME_FLAGS: '-y',
      BRAVE_FLAGS: '-z',
      UNSET: undefined,
    })
    expect(env).toEqual({ HOME: '/home/a', PATH: '/usr/bin' })
    // The lane's own flags come last, so a launcher's injected flags (before "$@") lose to them.
    const argv = laneChromeArgv({
      userDataDir: '/p',
      argv: ['--password-store=basic'],
      platform: 'linux',
      env: {},
    })
    expect(argv).toContain('--disable-extensions')
    expect(argv.at(-1)).toBe('--password-store=basic')
  })

  test('the window frame is measured once and implausible measures count as none', () => {
    expect(windowFrameFrom([640, 313], 640, 400)).toEqual({
      width: 0,
      height: 87,
    })
    expect(windowFrameFrom([640, 400], 640, 400)).toEqual({
      width: 0,
      height: 0,
    })
    expect(windowFrameFrom([700, 400], 640, 400)).toEqual({
      width: 0,
      height: 0,
    })
    expect(windowFrameFrom('x', 640, 400)).toEqual({ width: 0, height: 0 })
    expect(windowFrameFrom([0, 0], 640, 400)).toEqual({ width: 0, height: 0 })
  })

  test('printable keys carry their virtual key code', () => {
    expect(printableKeyCode('a')).toBe(65)
    expect(printableKeyCode('7')).toBe(55)
    expect(printableKeyCode('é')).toBe(0)
  })
})

/** A scripted Chrome on the far side of the pipe: answers the calls the view makes. */
function scriptedChrome(
  options: {
    innerSize?: [number, number]
    /** Answers a call its own way (true), or leaves it to the script below. */
    answer?: (
      method: string,
      reply: (result: unknown) => void,
      event: (method: string, params: unknown) => void
    ) => boolean
  } = {}
) {
  const calls: {
    method: string
    params?: Record<string, unknown>
    sessionId?: string
  }[] = []
  let feed: ((chunk: Uint8Array) => void) | undefined
  let killed = false
  const emit = (message: Record<string, unknown>) =>
    queueMicrotask(() => feed?.(encoder.encode(`${JSON.stringify(message)}\0`)))
  const spawn: PipeSpawn = (argv) => {
    calls.push({ method: 'spawn', params: { argv } })
    return {
      write(text) {
        const call = JSON.parse(text) as {
          id: number
          method: string
          params?: Record<string, unknown>
          sessionId?: string
        }
        calls.push({
          method: call.method,
          ...(call.params ? { params: call.params } : {}),
          ...(call.sessionId ? { sessionId: call.sessionId } : {}),
        })
        const reply = (result: unknown) => emit({ id: call.id, result })
        const event = (method: string, params: unknown) => emit({ method, params, sessionId: 'S1' })
        if (options.answer?.(call.method, reply, event)) return
        switch (call.method) {
          // Chrome's own order: the browser session announces the target and the attach before
          // the replies, so the client hears of S1 before it knows S1 is its page.
          case 'Target.createTarget':
            emit({
              method: 'Target.targetCreated',
              params: { targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank' } },
            })
            return reply({ targetId: 'T1' })
          case 'Target.attachToTarget':
            emit({
              method: 'Target.attachedToTarget',
              params: {
                sessionId: 'S1',
                targetInfo: { targetId: 'T1', type: 'page', url: 'about:blank', attached: true },
                waitingForDebugger: false,
              },
            })
            return reply({ sessionId: 'S1' })
          case 'Browser.getWindowForTarget':
            return reply({ windowId: 7 })
          case 'Page.navigate':
            reply({ frameId: 'F1', loaderId: 'L1' })
            emit({
              method: 'Page.frameNavigated',
              params: { frame: { id: 'F1', url: call.params?.url } },
              sessionId: 'S1',
            })
            emit({
              method: 'Page.lifecycleEvent',
              params: { name: 'load', loaderId: 'L1', frameId: 'F1' },
              sessionId: 'S1',
            })
            return
          case 'Runtime.evaluate': {
            const expression = call.params?.expression
            if (expression === 'document.title') return reply({ result: { value: 'Hello' } })
            if (expression === '[innerWidth, innerHeight]')
              return reply({ result: { value: options.innerSize ?? [0, 0] } })
            if (expression === 'throw') return reply({ exceptionDetails: { text: 'Uncaught' } })
            return reply({ result: { value: 42 } })
          }
          default:
            return reply({})
        }
      },
      read(onChunk) {
        feed = onChunk
      },
      kill() {
        killed = true
      },
    }
  }
  return { calls, spawn, emit, killed: () => killed }
}

const viewOptions = (path?: string) =>
  ({
    width: 800,
    height: 600,
    headless: true,
    backend: {
      type: 'chrome',
      url: false,
      argv: ['--x'],
      ...(path ? { path } : {}),
    },
    dataStore: { directory: '/profile' },
    console: () => undefined,
  }) as unknown as Parameters<typeof createPipeWebView>[0]

describe('pipe web view', () => {
  test('starts its own target, navigates to the load and reads the title', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      platform: 'linux',
      env: {},
    })
    await view.navigate('https://example.test/')
    expect(view.url).toBe('https://example.test/')
    expect(view.title).toBe('Hello')
    expect(await view.evaluate('1 + 41')).toBe(42)
    await expect(view.evaluate('throw')).rejects.toThrow('Uncaught')
    const spawnArgv = chrome.calls[0]?.params?.argv as string[]
    expect(spawnArgv[0]).toBe('/chrome')
    expect(spawnArgv).toContain('--user-data-dir=/profile')
    expect(chrome.calls.slice(1, 7).map((call) => call.method)).toEqual([
      'Target.setDiscoverTargets',
      'Target.createTarget',
      'Target.attachToTarget',
      'Target.setAutoAttach',
      'Page.enable',
      'Page.setLifecycleEventsEnabled',
    ])
    expect(chrome.calls.find((call) => call.method === 'Page.navigate')?.sessionId).toBe('S1')
  })

  test('a page that sends itself elsewhere before its load settles the navigation', async () => {
    const chrome = scriptedChrome({
      answer: (method, reply, event) => {
        if (method !== 'Page.navigate') return false
        const committed = (loaderId: string, url: string) =>
          event('Page.frameNavigated', { frame: { id: 'F1', loaderId, url } })
        reply({ frameId: 'F1', loaderId: 'L1' })
        committed('L1', 'https://example.test/old')
        committed('L2', 'https://example.test/new')
        return true
      },
    })
    const view = createPipeWebView(viewOptions('/chrome'), { spawn: chrome.spawn, env: {} })
    await view.navigate('https://example.test/old')
    expect(view.url).toBe('https://example.test/new')
  })

  test('a reload waits for the document it loads, and the address keeps its fragment', async () => {
    let loads: (() => void) | undefined
    const chrome = scriptedChrome({
      answer: (method, reply, event) => {
        if (method !== 'Page.reload') return false
        reply({})
        event('Page.frameNavigated', {
          frame: { id: 'F1', loaderId: 'L2', url: 'https://example.test/', urlFragment: '#/a' },
        })
        loads = () => event('Page.lifecycleEvent', { name: 'load', loaderId: 'L2', frameId: 'F1' })
        return true
      },
    })
    const view = createPipeWebView(viewOptions('/chrome'), { spawn: chrome.spawn, env: {} })
    await view.navigate('https://example.test/')
    let done = false
    const reload = view.reload?.().then(() => (done = true))
    await Bun.sleep(1)
    expect(view.url).toBe('https://example.test/#/a')
    expect(done).toBe(false)
    loads?.()
    await reload
    expect(done).toBe(true)
  })

  test('an address opened after a reload that got no page settles on its own load', async () => {
    const chrome = scriptedChrome({
      answer: (method, reply, event) => {
        if (method === 'Page.reload') {
          // The server answered with nothing to show: no document ever comes.
          reply({})
          return true
        }
        if (method !== 'Page.navigate') return false
        reply({ frameId: 'F1', loaderId: 'L2' })
        event('Page.frameNavigated', {
          frame: { id: 'F1', loaderId: 'L2', url: 'https://example.test/next' },
        })
        setTimeout(
          () => event('Page.lifecycleEvent', { name: 'load', loaderId: 'L2', frameId: 'F1' }),
          5
        )
        return true
      },
    })
    const view = createPipeWebView(viewOptions('/chrome'), { spawn: chrome.spawn, env: {} })
    const settled: string[] = []
    const reload = view.reload?.().then(() => settled.push('reload'))
    await Bun.sleep(1)
    await view.navigate('https://example.test/next').then(() => settled.push('address'))
    await reload
    expect(settled.toSorted()).toEqual(['address', 'reload'])
  }, 2_000)

  test('a window the page opens is closed before it loads; the page and unrelated targets are not', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), { spawn: chrome.spawn, env: {} })
    await view.navigate('https://example.test/')
    expect(chrome.calls.find((call) => call.method === 'Target.setAutoAttach')).toMatchObject({
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
    })
    const attached = (
      sessionId: string,
      targetInfo: Record<string, unknown>,
      waitingForDebugger = true
    ) =>
      chrome.emit({
        method: 'Target.attachedToTarget',
        params: { sessionId, targetInfo, waitingForDebugger },
      })
    const before = chrome.calls.length
    // The page itself, attached a second time, and a page that was there from the start.
    attached('S2', { targetId: 'T1', type: 'page' }, false)
    attached('W0', { targetId: 'P0', type: 'page' }, false)
    attached('W1', { targetId: 'P1', type: 'page', openerId: 'T1' })
    // A middle click: no opener is named.
    attached('W2', { targetId: 'P2', type: 'page' })
    attached('W3', { targetId: 'P3', type: 'worker', openerId: 'T1' })
    await Bun.sleep(1)
    // Its requests are held before it runs, so a link that works once is not used up by it.
    expect(
      chrome.calls
        .slice(before)
        .map((call) => [call.method, call.sessionId ?? call.params?.targetId])
    ).toEqual([
      ['Runtime.runIfWaitingForDebugger', 'W0'],
      ['Fetch.enable', 'W1'],
      ['Runtime.runIfWaitingForDebugger', 'W1'],
      ['Target.closeTarget', 'P1'],
      ['Fetch.enable', 'W2'],
      ['Runtime.runIfWaitingForDebugger', 'W2'],
      ['Target.closeTarget', 'P2'],
      ['Runtime.runIfWaitingForDebugger', 'W3'],
    ])
  })

  test('documents of windows the page opens are paused for the lane; its own page goes on', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), { spawn: chrome.spawn, env: {} })
    const gated: unknown[] = []
    await view.windows?.gateDocuments((event) => gated.push(event.data))
    // Asked of the browser itself (no session), before any window exists.
    expect(chrome.calls.at(-1)).toEqual({
      method: 'Fetch.enable',
      params: { patterns: [{ requestStage: 'Request', resourceType: 'Document' }] },
    })
    const paused = (frameId: string, requestId: string, sessionId?: string) =>
      chrome.emit({
        method: 'Fetch.requestPaused',
        params: { requestId, frameId, resourceType: 'Document' },
        ...(sessionId ? { sessionId } : {}),
      })
    const before = chrome.calls.length
    paused('T1', 'own')
    paused('T2', 'window')
    paused('T1', 'in-page-session', 'S1')
    await view.evaluate('1')
    expect(chrome.calls.slice(before, -1)).toEqual([
      { method: 'Fetch.continueRequest', params: { requestId: 'own' } },
    ])
    expect(gated).toEqual([{ requestId: 'window', frameId: 'T2', resourceType: 'Document' }])
  })

  test.skipIf(process.platform === 'win32')(
    'a closed browser gives back both ends of its debugging pipe',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-lane-pipe-'))
      const openFiles = () => readdirSync('/dev/fd').length
      try {
        // Stands in for Chrome: it holds the pipe until it is stopped.
        const browser = join(directory, 'browser')
        writeFileSync(browser, '#!/bin/sh\nexec cat <&3 >/dev/null\n', { mode: 0o700 })
        const before = openFiles()
        for (let launch = 0; launch < 5; launch += 1)
          createPipeWebView(viewOptions(browser), { env: {} }).close()
        const deadline = Date.now() + 4_000
        while (openFiles() > before && Date.now() < deadline) await Bun.sleep(5)
        expect(openFiles()).toBeLessThanOrEqual(before)
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  )

  test('page events reach listeners; other sessions are ignored', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      env: {},
    })
    const seen: unknown[] = []
    view.addEventListener('Page.screencastFrame', (event) => seen.push(event.data))
    await view.navigate('about:blank')
    chrome.emit({
      method: 'Page.screencastFrame',
      params: { sessionId: 1 },
      sessionId: 'S1',
    })
    chrome.emit({
      method: 'Page.screencastFrame',
      params: { sessionId: 2 },
      sessionId: 'S2',
    })
    await Bun.sleep(1)
    expect(seen).toEqual([{ sessionId: 1 }])
  })

  test("the page's own attach, announced before the reply, is never taken as a frame", async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      env: {},
    })
    const page: unknown[] = []
    const framed: unknown[] = []
    const pageAttach: unknown[] = []
    view.addEventListener('Fetch.requestPaused', (event) => page.push(event.data))
    view.frames!.addEventListener('Fetch.requestPaused', (event) => framed.push(event.data))
    // A browser-level event before the page session is known is not the page's either.
    view.addEventListener('Target.attachedToTarget', (event) => pageAttach.push(event.data))
    await view.navigate('about:blank')
    expect(pageAttach).toEqual([])

    chrome.emit({
      method: 'Fetch.requestPaused',
      params: { requestId: 'R1', request: { url: 'https://example.test/' } },
      sessionId: 'S1',
    })
    // A browser-level pause (no session) belongs to neither.
    chrome.emit({ method: 'Fetch.requestPaused', params: { requestId: 'R0' } })
    await Bun.sleep(1)
    // Exactly one handler sees the page's paused request, so it is continued once.
    expect(page).toEqual([{ requestId: 'R1', request: { url: 'https://example.test/' } }])
    expect(framed).toEqual([])
    await expect(view.frames!.cdp('S1', 'Fetch.continueRequest')).rejects.toThrow('not attached')
  })

  test('an attached frame is a session of its own: its events and calls stay in it', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      env: {},
    })
    const page: unknown[] = []
    const framed: { data: unknown; sessionId: string }[] = []
    view.addEventListener('Runtime.bindingCalled', (event) => page.push(event.data))
    view.frames!.addEventListener('Runtime.bindingCalled', (event) => framed.push(event))
    await view.navigate('about:blank')
    // Before it attaches, a session is no frame of this page's.
    await expect(view.frames!.cdp('F-S', 'Runtime.enable')).rejects.toThrow('not attached')
    chrome.emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'F-S',
        targetInfo: { type: 'iframe', targetId: 'F2' },
      },
      sessionId: 'S1',
    })
    // Another page's attach does not make its session one of these frames.
    chrome.emit({
      method: 'Target.attachedToTarget',
      params: {
        sessionId: 'X-S',
        targetInfo: { type: 'iframe', targetId: 'X' },
      },
      sessionId: 'S9',
    })
    chrome.emit({
      method: 'Runtime.bindingCalled',
      params: { n: 1 },
      sessionId: 'F-S',
    })
    chrome.emit({
      method: 'Runtime.bindingCalled',
      params: { n: 2 },
      sessionId: 'S1',
    })
    chrome.emit({
      method: 'Runtime.bindingCalled',
      params: { n: 3 },
      sessionId: 'X-S',
    })
    await Bun.sleep(1)
    expect(page).toEqual([{ n: 2 }])
    expect(framed).toEqual([{ data: { n: 1 }, sessionId: 'F-S' }])
    await view.frames!.cdp('F-S', 'Runtime.runIfWaitingForDebugger')
    expect(chrome.calls.at(-1)).toEqual({
      method: 'Runtime.runIfWaitingForDebugger',
      sessionId: 'F-S',
    })
    chrome.emit({
      method: 'Target.detachedFromTarget',
      params: { sessionId: 'F-S' },
      sessionId: 'S1',
    })
    await Bun.sleep(1)
    await expect(view.frames!.cdp('F-S', 'Runtime.enable')).rejects.toThrow('not attached')
  })

  test('a window frame is measured on the first resize only and added to every resize', async () => {
    const chrome = scriptedChrome({ innerSize: [640, 313] })
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      env: {},
    })
    await view.resize(640, 400)
    await view.resize(800, 500)
    const bounds = chrome.calls
      .filter((call) => call.method === 'Browser.setWindowBounds')
      .map((call) => call.params?.bounds as { width: number; height: number })
      .map((box) => `${box.width}x${box.height}`)
    expect(bounds).toEqual(['640x400', '640x487', '800x587'])
    expect(
      chrome.calls.filter((call) => call.params?.expression === '[innerWidth, innerHeight]')
    ).toHaveLength(1)
  })

  test('no executable: every call fails with the reason, nothing is spawned', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions(), {
      spawn: chrome.spawn,
      env: {},
    })
    await expect(view.navigate('about:blank')).rejects.toThrow('no browser executable')
    expect(chrome.calls).toEqual([])
  })

  test('close asks the browser to close', async () => {
    const chrome = scriptedChrome()
    const view = createPipeWebView(viewOptions('/chrome'), {
      spawn: chrome.spawn,
      env: {},
    })
    await view.navigate('about:blank')
    view.close()
    expect(chrome.calls.at(-1)?.method).toBe('Browser.close')
    await expect(view.evaluate('1')).rejects.toThrow('closed')
  })
})

describe('the lane host on Windows', () => {
  test('Windows starts on Bun.WebView; ADEA_BROWSER_HOST chooses either way', () => {
    expect(laneBrowserHost('win32', {})).toBe('bun-webview')
    expect(laneBrowserHost('win32', { ADEA_BROWSER_HOST: 'pipe' })).toBe('pipe')
    expect(laneBrowserHost('linux', {})).toBe('pipe')
    expect(laneBrowserHost('darwin', {})).toBe('pipe')
    expect(laneBrowserHost('darwin', { ADEA_BROWSER_HOST: 'bun-webview' })).toBe('bun-webview')
  })

  test('a spawn that cannot hand over the pipe is not a lane failure: the view rethrows it', () => {
    expect(() =>
      createPipeWebView(viewOptions('/chrome'), {
        spawn: () => {
          throw new PipeUnsupportedError('no fds 3 and 4')
        },
        env: {},
      })
    ).toThrow(PipeUnsupportedError)
  })

  test('a pipe that cannot be handed over (EBADF) is a missing pipe, and its browser is stopped', () => {
    const ebadf = () =>
      Object.assign(new Error('EBADF: bad file descriptor, open'), { code: 'EBADF' })
    expect(pipeHandoverError(ebadf())).toBeInstanceOf(PipeUnsupportedError)
    expect(pipeHandoverError(new Error('EBADF: bad file descriptor, open'))).toBeInstanceOf(
      PipeUnsupportedError
    )
    expect(pipeHandoverError(Object.assign(new Error('nope'), { code: 'ENOENT' }))).toBeUndefined()
    expect(pipeHandoverError(new Error('disk full'))).toBeUndefined()

    // Thrown by the spawn itself.
    expect(() =>
      createPipeWebView(viewOptions('/chrome'), {
        spawn: () => {
          throw ebadf()
        },
        env: {},
      })
    ).toThrow(PipeUnsupportedError)

    // Thrown once the browser is running: the browser is not left behind.
    let killed = 0
    expect(() =>
      createPipeWebView(viewOptions('/chrome'), {
        spawn: () => ({
          write() {},
          read() {
            throw ebadf()
          },
          kill() {
            killed += 1
          },
        }),
        env: {},
      })
    ).toThrow(PipeUnsupportedError)
    expect(killed).toBe(1)
  })

  test('with ADEA_BROWSER_HOST=pipe, an EBADF spawn moves every lane to Bun.WebView', () => {
    const made: string[] = []
    let spawns = 0
    const factory = laneHostFactory({
      platform: 'win32',
      env: { ADEA_BROWSER_HOST: 'pipe' },
      pipe: (options, unusable) =>
        createPipeWebView(options, {
          spawn: () => {
            spawns += 1
            throw Object.assign(new Error('EBADF: bad file descriptor, open'), { code: 'EBADF' })
          },
          env: {},
          onExitBeforeFirstRecord: unusable,
        }),
      bunWebView: () => {
        made.push('bun-webview')
        return {} as BrowserWebView
      },
    })
    factory(viewOptions('/chrome'))
    factory(viewOptions('/chrome'))
    expect(spawns).toBe(1)
    expect(made).toEqual(['bun-webview', 'bun-webview'])
  })

  test('an exit before any record is reported; an exit after one is not', async () => {
    const run = () => {
      const chrome = scriptedChrome()
      let exit: ((code: number | null, signal: string | null) => void) | undefined
      let silent = 0
      const view = createPipeWebView(viewOptions('/chrome'), {
        spawn: (argv, options) => {
          exit = options.onExit
          return chrome.spawn(argv, options)
        },
        env: {},
        onExitBeforeFirstRecord: () => {
          silent += 1
        },
      })
      return { view, exit: () => exit?.(1, null), silent: () => silent }
    }
    const dead = run()
    dead.exit()
    expect(dead.silent()).toBe(1)

    const alive = run()
    await alive.view.navigate('about:blank')
    alive.exit()
    expect(alive.silent()).toBe(0)
  })

  test('a browser or page that dies says so once, fails what waits on it, and a closed one is silent', async () => {
    let exit: ((code: number | null, signal: string | null) => void) | undefined
    const start = () => {
      const chrome = scriptedChrome({
        // The page commits and never finishes loading.
        answer: (method, reply) => {
          if (method !== 'Page.navigate') return false
          reply({ frameId: 'F1', loaderId: 'L1' })
          return true
        },
      })
      const gone: string[] = []
      const view = createPipeWebView(viewOptions('/chrome'), {
        spawn: (argv, options) => {
          exit = options.onExit
          return chrome.spawn(argv, options)
        },
        env: {},
      })
      view.onGone?.((reason) => gone.push(reason))
      return { chrome, view, gone }
    }
    const killed = start()
    const waiting = killed.view.navigate('https://example.test/')
    waiting.catch(() => undefined)
    await Bun.sleep(1)
    exit?.(null, 'SIGKILL')
    expect(killed.gone).toEqual(['the browser process exited'])
    await expect(waiting).rejects.toThrow('exited')

    const crashed = start()
    await crashed.view.evaluate('1')
    crashed.chrome.emit({ method: 'Target.targetCrashed', params: { targetId: 'other' } })
    crashed.chrome.emit({ method: 'Target.targetCrashed', params: { targetId: 'T1' } })
    await Bun.sleep(1)
    expect(crashed.gone).toEqual(['the page crashed'])

    const closed = start()
    await closed.view.evaluate('1')
    closed.view.close()
    exit?.(0, null)
    expect(closed.gone).toEqual([])
  })

  test('the factory falls back to Bun.WebView for good once the pipe cannot work', () => {
    const made: string[] = []
    const fake = (name: string) => ({ name }) as unknown as BrowserWebView
    let unusable: (() => void) | undefined
    let pipeFails = false
    const factory = (platform: NodeJS.Platform) =>
      laneHostFactory({
        platform,
        env: { ADEA_BROWSER_HOST: 'pipe' },
        pipe: (_options, onUnusable) => {
          made.push('pipe')
          unusable = onUnusable
          if (pipeFails) throw new PipeUnsupportedError('no pipe')
          return fake('pipe')
        },
        bunWebView: () => {
          made.push('bun-webview')
          return fake('bun-webview')
        },
      })
    const options = viewOptions('/chrome')

    // Windows: a browser that dies before answering moves the next launch to Bun.WebView.
    const windows = factory('win32')
    windows(options)
    unusable?.()
    windows(options)
    windows(options)
    expect(made).toEqual(['pipe', 'bun-webview', 'bun-webview'])

    // Linux: the same exit is a browser crash, and the pipe stays.
    made.length = 0
    const linux = factory('linux')
    linux(options)
    unusable?.()
    linux(options)
    expect(made).toEqual(['pipe', 'pipe'])

    // Any platform: a spawn that cannot open the pipe falls back at once.
    made.length = 0
    pipeFails = true
    const unsupported = factory('linux')
    expect((unsupported(options) as unknown as { name: string }).name).toBe('bun-webview')
    unsupported(options)
    expect(made).toEqual(['pipe', 'bun-webview', 'bun-webview'])
  })

  test('other launch errors are not taken as a missing pipe', () => {
    const factory = laneHostFactory({
      platform: 'win32',
      env: { ADEA_BROWSER_HOST: 'pipe' },
      pipe: () => {
        throw new Error('disk full')
      },
      bunWebView: () => ({}) as BrowserWebView,
    })
    expect(() => factory(viewOptions('/chrome'))).toThrow('disk full')
  })
})

describe('pane input batches', () => {
  test('events are bounded and malformed ones dropped, order kept', () => {
    const batch = parseLaneInputBatch({
      kind: 'batch',
      seq: 3,
      events: [
        { t: 'move', x: 1, y: 2, b: 0, m: 0 },
        { t: 'move', x: -1, y: 2 },
        { t: 'wheel', x: 1, y: 1, dx: 0, dy: 99_999 },
        { t: 'down', x: 1, y: 2, button: 2, b: 2, n: 9, m: 99 },
        {
          t: 'key',
          type: 'down',
          key: 'a',
          code: 'KeyA',
          kc: 65,
          text: 'a',
          m: 8,
          loc: 0,
        },
        { t: 'popup', id: 'p1', choice: { index: 0 } },
        { t: 'popup', id: 'x1' },
        { t: 'nope' },
      ],
    })
    expect(batch?.seq).toBe(3)
    expect(batch?.events.map((event) => event.t)).toEqual(['move', 'down', 'key', 'popup'])
    expect(batch?.events[1]).toMatchObject({
      button: 'right',
      clickCount: 1,
      modifiers: 0,
    })
    expect(parseLaneInputBatch({ kind: 'batch', seq: -1, events: [] })).toBeUndefined()
    expect(
      parseLaneInputBatch({
        kind: 'batch',
        seq: 1,
        events: Array.from({ length: INPUT_BATCH_EVENTS_MAX + 1 }, () => ({
          t: 'text',
          text: 'a',
        })),
      })
    ).toBeUndefined()
  })

  test('a wheel is a mouseWheel with its real delta; a press keeps its buttons and click count', () => {
    const wheel = parseLaneInputEvent({
      t: 'wheel',
      x: 10,
      y: 20,
      dx: 0,
      dy: 120.5,
      m: 0,
    })!
    expect(cdpInputFor(wheel, 'linux')).toEqual({
      method: 'Input.dispatchMouseEvent',
      params: {
        type: 'mouseWheel',
        x: 10,
        y: 20,
        deltaX: 0,
        deltaY: 120.5,
        modifiers: 0,
      },
    })
    const press = parseLaneInputEvent({
      t: 'down',
      x: 1,
      y: 2,
      button: 0,
      b: 1,
      n: 2,
      m: 0,
    })!
    expect(cdpInputFor(press, 'linux')?.params).toMatchObject({
      type: 'mousePressed',
      button: 'left',
      buttons: 1,
      clickCount: 2,
    })
  })

  test('keys: text types, shortcuts do not, macOS editing commands are named', () => {
    const typed = parseLaneInputEvent({
      t: 'key',
      type: 'down',
      key: 'a',
      code: 'KeyA',
      kc: 65,
      text: 'a',
      m: 0,
      loc: 0,
    })!
    expect(cdpInputFor(typed, 'linux')?.params).toMatchObject({
      type: 'keyDown',
      text: 'a',
    })
    const selectAll = parseLaneInputEvent({
      t: 'key',
      type: 'down',
      key: 'a',
      code: 'KeyA',
      kc: 65,
      text: 'a',
      m: 4,
      loc: 0,
    })!
    const mac = cdpInputFor(selectAll, 'darwin')?.params
    expect(mac).toMatchObject({ type: 'rawKeyDown', commands: ['selectAll'] })
    expect(mac).not.toHaveProperty('text')
    expect(cdpInputFor(selectAll, 'linux')?.params).not.toHaveProperty('commands')
    const enter = parseLaneInputEvent({
      t: 'key',
      type: 'down',
      key: 'Enter',
      m: 0,
    })!
    expect(cdpInputFor(enter, 'linux')?.params).toMatchObject({
      windowsVirtualKeyCode: 13,
      code: 'Enter',
      text: '\r',
    })
    const text = parseLaneInputEvent({ t: 'text', text: 'pasted' })!
    expect(cdpInputFor(text, 'linux')).toEqual({
      method: 'Input.insertText',
      params: { text: 'pasted' },
    })
    expect(cdpInputFor(parseLaneInputEvent({ t: 'copy', id: 1 })!, 'linux')).toBeUndefined()
  })

  test('macOS editing commands', () => {
    expect(macEditingCommands('z', 4 | 8)).toEqual(['redo'])
    expect(macEditingCommands('ArrowLeft', 4 | 8)).toEqual([
      'moveToBeginningOfLineAndModifySelection',
    ])
    expect(macEditingCommands('ArrowRight', 1)).toEqual(['moveWordRight'])
    expect(macEditingCommands('Backspace', 1)).toEqual(['deleteWordBackward'])
    expect(macEditingCommands('a', 2)).toEqual([])
  })

  test('a frame reflects the newest batch Chrome had handled when it drew it', () => {
    const handled = [
      { seq: 1, at: 100 },
      { seq: 2, at: 120 },
      { seq: 3, at: 150 },
    ]
    expect(reflectedInputSequence(handled, 90)).toBeUndefined()
    expect(reflectedInputSequence(handled, 130)).toBe(2)
    expect(reflectedInputSequence(handled, 500)).toBe(3)
  })

  test('the page state a frame carries: scroll, scale, content size and input sequence', () => {
    expect(
      framePage(
        { scrollOffsetX: 0, scrollOffsetY: 240.5, pageScaleFactor: 1 },
        { width: 800, height: 3000 },
        7
      )
    ).toEqual({
      scrollX: 0,
      scrollY: 240.5,
      scale: 1,
      contentWidth: 800,
      contentHeight: 3000,
      inputSequence: 7,
    })
  })
})

describe('page agent reports', () => {
  test('pointer and page reports are bounded keywords and colours', () => {
    expect(parseLaneAgentReport('{"kind":"pointer","cursor":"url(x.png), pointer"}')).toEqual({
      kind: 'pointer',
      cursor: 'pointer',
      scrollsDocument: true,
    })
    expect(laneCursor('expression(alert(1))')).toBe('default')
    expect(laneBackground('rgb(255, 255, 255)')).toBe('rgb(255, 255, 255)')
    expect(laneBackground('url(javascript:1)')).toBeUndefined()
    expect(parseLaneAgentReport('{"kind":"page","background":"red"}')).toEqual({
      kind: 'page',
    })
  })

  test('a select popup keeps its options in order; other controls their value and bounds', () => {
    const select = parseLaneAgentReport(
      JSON.stringify({
        kind: 'popup',
        id: 'p2',
        control: 'select',
        rect: { x: 1, y: 2, width: 3, height: 4 },
        selectedIndex: 1,
        options: [{ label: 'A' }, { label: 'B', disabled: true, group: 'G' }],
      })
    )
    expect(select).toMatchObject({
      kind: 'popup',
      id: 'p2',
      selectedIndex: 1,
      options: [
        { index: 0, label: 'A', disabled: false, group: '' },
        { index: 1, label: 'B', disabled: true, group: 'G' },
      ],
    })
    const date = parseLaneAgentReport(
      JSON.stringify({
        kind: 'popup',
        id: 'p3',
        control: 'date',
        value: '2026-11-25',
        min: '2026-01-01',
      })
    )
    expect(date).toMatchObject({
      control: 'date',
      value: '2026-11-25',
      min: '2026-01-01',
    })
    expect(
      parseLaneAgentReport(JSON.stringify({ kind: 'popup', id: 'p3', control: 'file' }))
    ).toBeUndefined()
    expect(
      parseLaneAgentReport(JSON.stringify({ kind: 'popup', id: '1', control: 'date' }))
    ).toBeUndefined()
    expect(parseLaneAgentReport('x'.repeat(70_000))).toBeUndefined()
  })

  test('a popup choice is an option index or a plain value', () => {
    expect(popupChoice({ index: 2 })).toEqual({ index: 2 })
    expect(popupChoice({ value: '2026-11-25' })).toEqual({
      value: '2026-11-25',
    })
    expect(popupChoice({ value: '#ff0000' })).toEqual({ value: '#ff0000' })
    expect(popupChoice({ value: "'); alert(1); ('" })).toBeUndefined()
    expect(popupChoice({ index: -1 })).toBeUndefined()
  })
})

/** A JPEG header with just a start-of-frame segment, enough for its size. */
function jpegHeader(width: number, height: number, marker = 0xc0): Uint8Array {
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    marker,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  ])
}

describe('screencast frames', () => {
  test('frame rate: 60 for a small frame, 30 otherwise', () => {
    expect(screencastFpsFor(1280, 800)).toBe(SCREENCAST_FPS_MAX)
    expect(screencastFpsFor(2560, 1600)).toBe(30)
    expect(laneFps({ width: 640, height: 400 })).toBe(60)
    expect(laneFps({ width: 1600, height: 1000 })).toBe(30)
  })

  test('a JPEG reads its size from its frame header', () => {
    expect(jpegPixelSize(jpegHeader(1280, 800))).toEqual({
      width: 1280,
      height: 800,
    })
    expect(jpegPixelSize(jpegHeader(1280, 626, 0xc2))).toEqual({
      width: 1280,
      height: 626,
    })
    expect(jpegPixelSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeUndefined()
    expect(jpegPixelSize(jpegHeader(0, 0))).toBeUndefined()
  })

  test('a phone-sized page in a window held at its minimum width is found in its surface', () => {
    const phone = { width: 390, height: 844 }
    // macOS screencasts the whole 500 px window: 1000x1688 fitted into 780 px wide.
    expect(pageSurface({ width: 780, height: 1317 }, phone, phone)).toEqual({
      width: 500,
      height: 844,
    })
    // The metadata may name the surface itself.
    expect(pageSurface({ width: 780, height: 1317 }, { width: 500, height: 844 }, phone)).toEqual({
      width: 500,
      height: 844,
    })
    // A short page in a window held at its minimum height.
    expect(
      pageSurface(
        { width: 1600, height: 1000 },
        { width: 800, height: 300 },
        {
          width: 800,
          height: 300,
        }
      )
    ).toEqual({ width: 800, height: 500 })
    // The page itself, or a shape no window minimum explains (mid-resize), is no surface.
    expect(pageSurface({ width: 780, height: 1688 }, phone, phone)).toBeUndefined()
    expect(
      pageSurface(
        { width: 1280, height: 626 },
        { width: 640, height: 400 },
        {
          width: 1280,
          height: 720,
        }
      )
    ).toBeUndefined()
    expect(
      pageSurface(
        { width: 2560, height: 1000 },
        { width: 1280, height: 720 },
        {
          width: 1280,
          height: 720,
        }
      )
    ).toBeUndefined()
    expect(pageSurface(undefined, phone, phone)).toBeUndefined()
  })

  test('pixels from a surface mid-resize do not match the CSS size their metadata names', () => {
    expect(frameAspectMatches({ width: 1280, height: 800 }, { width: 640, height: 400 })).toBe(true)
    expect(frameAspectMatches({ width: 1248, height: 800 }, { width: 800, height: 513 })).toBe(true)
    expect(frameAspectMatches({ width: 1280, height: 626 }, { width: 640, height: 400 })).toBe(
      false
    )
    expect(frameAspectMatches({ width: 1248, height: 800 }, { width: 640, height: 400 })).toBe(
      false
    )
  })
})
