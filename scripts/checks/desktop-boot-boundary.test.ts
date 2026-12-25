import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { frameResponse } from '../../apps/desktop/shell/src/app-packages/frame.ts'
import { BASELINED_ORIGINS, isDesktopCreditUsageEndpoint } from './check-desktop-origins.ts'

import { startDirectPreview } from '../../apps/desktop/shell/src/dev-runtime/peer/preview-controller.ts'

const AVATAR_RESOLVER = 'apps/desktop/shell/src/dev-runtime/github/untrusted.ts'
// Direct pairing dials the machine the person paired with (`adea serve --listen`), at the
// Tailscale or LAN address `adea pair` printed: a route the person chose, not a fixed origin, and
// only from the shell process. Every such request is built by this one helper, and nothing else in
// the file may name a remote URL (docs/privacy.md, "Adea listens on the network in one case only").
const DIRECT_PAIR_CLIENT = 'apps/desktop/shell/src/pi-device/direct-client.ts'
const DIRECT_PAIR_URL = 'http://${address}${path}'
// This expression draws an exact app-granted host into a sandboxed frame's CSP, not a shell URL.
const FRAME_POLICY_FILE = 'apps/desktop/shell/src/app-packages/frame.ts'
const FRAME_HOST_SOURCE = 'https://${host}'
// Git's credential helper is a shell script; this is its `case` pattern for hosts that may get the
// token, not a URL. The literal is exact, so any other address in that file is still refused.
const GIT_CREDENTIAL_FILE = 'apps/desktop/shell/src/dev-runtime/connections/transport-env.ts'
const GIT_CREDENTIAL_PATTERN =
  'https://*|http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*'

const root = fileURLToPath(new URL('../..', import.meta.url))
const shellRoot = join(root, 'apps/desktop/shell')
const entry = join(shellRoot, 'src/bun/index.ts')

const SHELL_EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js']
// Electrobun's build output (and the client copy inside it) is not shell
// source; scanning it would read the whole bundled client.
const SKIP = new Set([
  'node_modules',
  'dist',
  'dist-desktop',
  '.hutch',
  'build',
  'artifacts',
  '.turbo',
  // The packaged evidence lane's scripts name hostile SSRF targets on purpose;
  // they are offline proof tooling, never served by the shell.
  'packaged-browser-matrix.ts',
])

async function shellSources(): Promise<Array<{ path: string; source: string }>> {
  const files: string[] = []
  async function walk(directory: string) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (item.isDirectory()) {
        if (!SKIP.has(item.name)) await walk(join(directory, item.name))
        continue
      }
      if (
        !SKIP.has(item.name) &&
        SHELL_EXTENSIONS.some((extension) => item.name.endsWith(extension))
      ) {
        files.push(join(directory, item.name))
      }
    }
  }
  await walk(shellRoot)
  return Promise.all(
    files.map(async (path) => ({
      path: path.slice(root.length),
      source: await readFile(path, 'utf8'),
    }))
  )
}

// The Electrobun shell's boot is the serving main process:
// it binds loopback, serves the built client from disk, injects the bridge, and
// opens the window at that loopback origin. These assertions pin the parts the
// shell cannot get wrong without handing the client a remote page or a wider
// file surface than the bundle.
describe('desktop shell boot', () => {
  test('pins the window and the server to loopback', async () => {
    const source = await readFile(entry, 'utf8')
    const windowUrl = /url:\s*`([^`]+)`/.exec(source)?.[1] ?? ''

    expect(source).toContain("hostname: '127.0.0.1'")
    expect(source).toContain('url: `http://127.0.0.1:${PORT}/`')
    expect(windowUrl).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\$\{PORT\}\//)
    expect(source).toContain('new BrowserWindow(')
    expect(source).not.toContain('ADEA_WEB_URL')
  })

  test('serves every remote URL in the shell from loopback', async () => {
    // The baselined non-cloud origins (the release feed the update check
    // polls) are shell-process endpoints, documented in
    // `check-desktop-origins.ts`; nothing here serves them to the webview.
    const violations: string[] = []
    const directPairUrls: string[] = []
    const framePolicyHosts: string[] = []
    for (const { path, source } of await shellSources()) {
      const baselined = new Set(
        BASELINED_ORIGINS.filter((origin) => !origin.files || origin.files.includes(path)).map(
          (origin) => new URL(origin.origin).host
        )
      )
      for (const [index, line] of source.split('\n').entries()) {
        const trimmed = line.trim()
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/**'))
          continue
        for (const literal of line.match(/https?:\/\/[^\s'"`)]+/g) ?? []) {
          const host = /^https?:\/\/([^/:]+)/.exec(literal)?.[1] ?? ''
          if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') continue
          if (baselined.has(host) || isDesktopCreditUsageEndpoint(path, literal)) continue
          // A forge's host-relative avatar path resolves against the forge host the user connected;
          // it names no fixed origin (dev-runtime/github/untrusted.ts avatarUrl).
          if (path === AVATAR_RESOLVER && host === '${host}${value}') continue
          if (path === GIT_CREDENTIAL_FILE && literal === GIT_CREDENTIAL_PATTERN) continue
          if (path === DIRECT_PAIR_CLIENT && literal === DIRECT_PAIR_URL) {
            directPairUrls.push(`${path}:${index + 1}`)
            continue
          }
          if (
            path === FRAME_POLICY_FILE &&
            literal === FRAME_HOST_SOURCE &&
            trimmed === 'const web = hosts.map((host) => `https://${host}`)'
          ) {
            framePolicyHosts.push(`${path}:${index + 1}`)
            continue
          }
          violations.push(`${path}:${index + 1} ${literal}`)
        }
      }
    }
    expect(violations).toEqual([])
    // The direct-pairing exception covers its one URL helper, not a pattern that may spread.
    expect(directPairUrls).toHaveLength(1)
    expect(framePolicyHosts).toHaveLength(1)
  })

  test('serves the paired preview on a generated local browser origin', async () => {
    const source = await readFile(
      join(shellRoot, 'src/dev-runtime/peer/preview-controller.ts'),
      'utf8'
    )
    expect(source).toContain("server.listen(0, '127.0.0.1')")

    const preview = await startDirectPreview({
      guestPort: 5173,
      // Merely starting the local listener must not contact a peer.
      call: async () => {
        throw new Error('unexpected peer request')
      },
      selection: {} as Parameters<typeof startDirectPreview>[0]['selection'],
    })
    try {
      const url = new URL(preview.url)
      expect(url.protocol).toBe('http:')
      expect(url.hostname).toMatch(/^[a-f0-9]{32}\.localhost$/)
      expect(Number(url.port)).toBeGreaterThan(0)
      expect(url.pathname).toBe('/')
    } finally {
      preview.close()
    }
  })

  test('keeps only exact app network grants in the sandboxed frame policy', () => {
    const origin = 'http://127.0.0.1:3000'
    const base = '/__apps/test/'
    const directives = (grants: Parameters<typeof frameResponse>[0]['grants']) => {
      const policy = frameResponse({ origin, base, grants }).headers.get('content-security-policy')
      return new Map(
        (policy ?? '').split('; ').map((directive) => {
          const [name, ...values] = directive.split(' ')
          return [name, values]
        })
      )
    }
    const defaultPolicy = directives(['network:*'])
    expect(defaultPolicy.get('default-src')).toEqual(["'none'"])
    expect(defaultPolicy.get('connect-src')).toEqual([`${origin}${base}`])
    expect(defaultPolicy.get('frame-src')).toEqual(["'none'"])

    const granted = directives(['network:granted.example.test'])
    expect(granted.get('connect-src')).toEqual([
      `${origin}${base}`,
      'https://granted.example.test',
      'wss://granted.example.test',
    ])
    expect(granted.get('frame-src')).toEqual(['https://granted.example.test'])
    // The frame's holder checks who frames the app (app-packages/frame.ts).
    expect(granted.has('frame-ancestors')).toBe(false)
    expect(granted.get('script-src')?.slice(1)).toEqual([origin])
  })

  test('exposes the desktop command endpoint and the bridge', async () => {
    const source = await readFile(entry, 'utf8')

    expect(source).toContain('createCommandSurface')
    // Since M10 #33 the whole /__adea/* surface — guarded invoke, handshake,
    // events, and the full-duplex channel — is the channel gateway's, and the
    // command surface is handed to it.
    expect(source).toContain('createChannelAuthority')
    expect(source).toContain('createChannelGateway')
    expect(source).toContain('gateway.handle')
    // The bridge script itself is served by the gateway (channel/bridge.ts);
    // the boot file only injects the one-time launch bootstrap into the
    // served document.
    expect(source).toContain('injectBridge')
    expect(source).toContain('__ADEA_LAUNCH_BOOTSTRAP__')
    expect(source).toContain('/__adea/bridge.js')
    // No CORS header lets a remote page read command results.
    expect(source).not.toContain('access-control-allow-origin')
  })

  test('serves the web app single-UI build without a desktop client build', async () => {
    const source = await readFile(entry, 'utf8')

    // The shell serves the web app's TanStack Start SPA output; there is no
    // second desktop client pipeline. The packaged app resolves the copy
    // Electrobun stages next to the bundled main process.
    expect(source).toContain("join(import.meta.dir, '../client')")
    expect(source).toContain("'../../../../web/dist-desktop/client'")
    expect(existsSync(join(root, 'apps/desktop/vite.config.ts'))).toBe(false)
    expect(existsSync(join(root, 'apps/desktop/src'))).toBe(false)
    expect(existsSync(join(root, 'apps/desktop/index.html'))).toBe(false)
    const clientBuild = await readFile(join(root, 'scripts/desktop/client.ts'), 'utf8')
    expect(clientBuild).toContain("'build:desktop-client-deps'")
    expect(clientBuild).toContain("'desktop:build'")

    // The client ships inside the bundle; a packaged app that only read the
    // repo path would serve nothing.
    const electrobunConfig = await readFile(
      join(root, 'apps/desktop/shell/electrobun.config.ts'),
      'utf8'
    )
    expect(electrobunConfig).toContain("'../../web/dist-desktop/client': 'client'")
  })

  test('confines the served client root to the bundled client directory', async () => {
    const source = await readFile(entry, 'utf8')

    // Encoded-path and confinement regressions run in adea-ai/app-framework's
    // serveClient suite; apps/desktop/tests/client-assets.test.ts checks
    // Adea's stale Agent Sim policy against this exact handler.
    expect(source).toContain('serveDesktopClient(request, CLIENT_ROOT, injectBridge)')
  })

  test('keeps dynamic code evaluation out of the shell', async () => {
    const violations = (await shellSources()).flatMap(({ path, source }) =>
      ['eval(', 'new Function(']
        .filter((token) => source.includes(token))
        .map((token) => `${path}: ${token}`)
    )

    expect(violations).toEqual([])
  })
})
