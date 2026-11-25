// The child-process WebView host, against a real Chrome when this machine has one.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createBunWebViewLaneEngine,
  type BrowserWebViewFactory,
} from '../shell/src/dev-runtime/browser/engine'
import { createBrowserLaneRegistry } from '../shell/src/dev-runtime/browser/lane-registry'
import { createSubprocessWebView } from '../shell/src/dev-runtime/browser/webview-host'
import { encodeCbor } from '../../../packages/types/src/dev-runtime'
import type { DevStreamFrame } from '../../../packages/types/src/dev-runtime'

function findChrome(): string | undefined {
  const candidates = [
    process.env.ADEA_TEST_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  const playwright = process.env.PLAYWRIGHT_BROWSERS_PATH ?? '/opt/pw-browsers'
  if (existsSync(playwright))
    for (const entry of readdirSync(playwright))
      if (/^chromium-\d+$/.test(entry))
        candidates.push(join(playwright, entry, 'chrome-linux64', 'chrome'))
  return candidates.find((path): path is string => Boolean(path) && existsSync(path!))
}

const chrome = findChrome()

describe('subprocess WebView host', () => {
  test.skipIf(!chrome)(
    'drives Chrome from a child process: calls, getters, events and close',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-webview-host-'))
      const view = createSubprocessWebView({
        width: 800,
        height: 600,
        headless: true,
        backend: {
          type: 'chrome',
          url: false,
          argv: ['--disable-background-networking', '--no-sandbox'],
          path: chrome,
        } as never,
        dataStore: { directory },
        console: () => {},
      })
      try {
        const frames: unknown[] = []
        view.addEventListener('Network.requestWillBeSent', (event) => frames.push(event.data))
        await view.navigate('about:blank')
        await view.cdp('Page.enable')
        await view.cdp('Network.enable')
        await view.navigate('data:text/html,<title>Host</title><p id="p">ok</p>')
        expect(view.url.startsWith('data:text/html')).toBe(true)
        expect(await view.evaluate('document.querySelector("#p").textContent')).toBe('ok')
        await Bun.sleep(200)
        expect(frames.length).toBeGreaterThan(0)
        const shot = await view.screenshot({ encoding: 'buffer', format: 'png' })
        expect(Buffer.isBuffer(shot)).toBe(true)
        expect(shot.subarray(1, 4).toString()).toBe('PNG')
        await expect(view.cdp('No.suchMethod')).rejects.toThrow()
      } finally {
        view.close()
        rmSync(directory, { recursive: true, force: true })
      }
      await expect(view.navigate('about:blank')).rejects.toThrow('exited')
    },
    60_000
  )

  test('a child that exits keeps its stderr and exit in the host log', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'adea-webview-log-'))
    const logPath = join(directory, 'logs', 'browser-host.log')
    try {
      const view = createSubprocessWebView(
        {
          width: 1,
          height: 1,
          headless: true,
          backend: { type: 'chrome', url: false },
          dataStore: { directory },
          console: () => {},
        },
        // A host that cannot run its program: it prints to stderr and exits.
        '/bin/sh',
        logPath
      )
      await expect(view.navigate('about:blank')).rejects.toThrow()
      await Bun.sleep(100)
      expect(readFileSync(logPath, 'utf8')).toContain('browser host exited')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.skipIf(!chrome)(
    'a live lane streams device-pixel frames and takes clicks and wheels under the pointer',
    async () => {
      const directory = mkdtempSync(join(tmpdir(), 'adea-webview-lane-'))
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: () =>
          new Response(
            `<!doctype html><title>Lane</title><body style="margin:0;font:16px sans-serif">
             <button id="b" style="position:absolute;left:40px;top:40px;width:120px;height:40px"
               onclick="window.clicked=1;report()">Click</button>
             <div id="pane" onscroll="report()"
               style="position:absolute;left:300px;top:0;width:200px;height:200px;overflow:auto">
               <div style="height:2000px">inner</div></div>
             <output id="out" style="position:fixed;bottom:0;left:0">0 0 0</output>
             <div style="height:3000px"></div>
             <script>
               function report() {
                 out.textContent = (window.clicked || 0) + ' ' + pane.scrollTop + ' ' + scrollY
               }
               addEventListener('scroll', report)
             </script></body>`,
            { headers: { 'content-type': 'text/html' } }
          ),
      })
      const factory: BrowserWebViewFactory = (options) =>
        createSubprocessWebView({
          ...options,
          backend: {
            ...options.backend,
            argv: [...(options.backend.argv ?? []), '--no-sandbox'],
            path: chrome,
          } as never,
        })
      const lanes = createBrowserLaneRegistry()
      const scope = {
        accountId: '00000000-0000-4000-8000-000000000001',
        workspaceId: '00000000-0000-4000-8000-000000000002',
        runtimeNodeId: '00000000-0000-4000-8000-000000000003',
      } as const
      const lane = lanes.create({ scope, runtimeSessionId: 'session-1', kind: 'task_owned' })
      const engine = createBunWebViewLaneEngine({ webViewFactory: factory, dataDir: directory })
      try {
        const url = `http://127.0.0.1:${server.port}/`
        await engine.navigate(lane, url, {
          admitHop: async (hop: string) => ({
            allowed: true as const,
            normalizedUrl: hop,
            pinnedAddresses: [{ address: '127.0.0.1', family: 4 as const }],
          }),
        } as never)
        await engine.applyViewport?.(lane, {
          width: 640,
          height: 400,
          deviceScaleFactor: 2,
          mobile: false,
        })
        const frames: DevStreamFrame[] = []
        const session = (direction: 'read' | 'write') => ({
          grant: {
            direction,
            maxFrameBytes: 8 * 1024 * 1024,
            resource: { id: lane.id, generation: lane.generation },
          },
          send: (frame: DevStreamFrame) => {
            frames.push(frame)
            if (frame.type === 'video')
              reader.onFrame?.({
                type: 'ack',
                throughSequence: frame.sequence,
                availableCreditBytes: 8 * 1024 * 1024,
              } as DevStreamFrame)
          },
          close: () => {},
          onFrame: undefined as ((frame: DevStreamFrame) => void) | undefined,
          onClose: undefined as (() => void) | undefined,
        })
        const reader = session('read')
        const writer = session('write')
        engine.attachStream(reader as never)
        engine.attachStream(writer as never)
        let offset = 0
        const send = (value: Record<string, unknown>) => {
          const bytes = encodeCbor(value)
          writer.onFrame?.({
            type: 'input',
            sequence: String(offset),
            generation: lane.generation,
            bytes,
          } as DevStreamFrame)
          offset += bytes.byteLength
        }
        const deadline = Date.now() + 10_000
        while (!frames.some((frame) => frame.type === 'video') && Date.now() < deadline)
          await Bun.sleep(50)
        const video = frames.find((frame) => frame.type === 'video')
        if (video?.type !== 'video') throw new Error('no screencast frame')
        // The frame reports the page's CSS size and holds twice its pixels.
        expect({ width: video.width, height: video.height }).toEqual({ width: 640, height: 400 })
        const bitmap = await createImageBitmapSize(video.bytes)
        expect(bitmap).toEqual({ width: 1280, height: 800 })

        send({ kind: 'click', x: 100, y: 60 })
        send({ kind: 'scroll', dx: 0, dy: 300, x: 400, y: 100 })
        send({ kind: 'scroll', dx: 0, dy: 200, x: 100, y: 300 })
        const read = async () => {
          const found = await engine.inspect(lane, {
            targetId: `browser-target-${lane.id}`,
            selector: '#out',
          } as never)
          const [clicked = 0, inner = 0, page = 0] = String((found as { name?: string }).name ?? '')
            .split(' ')
            .map(Number)
          return { clicked, inner, page }
        }
        let state = { clicked: 0, inner: 0, page: 0 }
        while (Date.now() < deadline) {
          await Bun.sleep(100)
          state = await read()
          if (state.clicked && state.inner > 0 && state.page > 0) break
        }
        expect(state.clicked).toBe(1)
        // The wheel over the inner pane scrolled it, not the page; the next one the page.
        expect(state.inner).toBeGreaterThan(0)
        expect(state.page).toBeGreaterThan(0)
      } finally {
        engine.close(lane)
        server.stop(true)
        rmSync(directory, { recursive: true, force: true })
      }
    },
    60_000
  )

  test('a child that cannot start rejects calls instead of hanging', async () => {
    const view = createSubprocessWebView(
      {
        width: 1,
        height: 1,
        headless: true,
        backend: { type: 'chrome', url: false },
        dataStore: { directory: tmpdir() },
        console: () => {},
      },
      '/usr/bin/false'
    )
    await expect(view.navigate('about:blank')).rejects.toThrow()
  })
})

/** A JPEG or PNG's pixel size, read from its header. */
async function createImageBitmapSize(
  bytes: Uint8Array
): Promise<{ width: number; height: number }> {
  if (bytes[0] === 0x89) {
    const view = new DataView(bytes.buffer, bytes.byteOffset)
    return { width: view.getUint32(16), height: view.getUint32(20) }
  }
  for (let at = 2; at < bytes.length;) {
    const marker = bytes[at + 1]!
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!
    if (marker >= 0xc0 && marker <= 0xc2)
      return {
        height: (bytes[at + 5]! << 8) | bytes[at + 6]!,
        width: (bytes[at + 7]! << 8) | bytes[at + 8]!,
      }
    at += 2 + length
  }
  throw new Error('not an image')
}
