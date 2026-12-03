// The Linux sign-in callback handler (shell/src/linux-url-scheme.ts): the desktop entry, the
// default-application line, and the forwarder that hands the URL to the running shell.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createOpenUrlSource,
  openUrlFromArgv,
  registerLinuxUrlScheme,
  urlHandlerDesktopEntry,
  withDefaultApplication,
  withOpenUrlSource,
} from '../shell/src/linux-url-scheme'
import { INSTANCE_SOCKET_FILE, serveInstanceActivation } from '../shell/src/single-instance'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'adea-url-'))
  roots.push(dir)
  return dir
}

describe('the desktop entry', () => {
  test('is hidden, handles only the scheme, and quotes its Exec arguments', () => {
    const entry = urlHandlerDesktopEntry({
      name: 'ADEA',
      scheme: 'adea',
      bunPath: '/home/a b/app/bin/bun',
      handlerPath: '/home/a b/data/open-url-handler.mjs',
    })
    expect(entry).toContain('NoDisplay=true\n')
    expect(entry).toContain('MimeType=x-scheme-handler/adea;\n')
    expect(entry).toContain(
      'Exec="/home/a b/app/bin/bun" "/home/a b/data/open-url-handler.mjs" %u\n'
    )
  })
})

describe('mimeapps.list', () => {
  test('adds the section to an empty list', () => {
    expect(withDefaultApplication('', 'x-scheme-handler/adea', 'a.desktop')).toBe(
      '[Default Applications]\nx-scheme-handler/adea=a.desktop\n'
    )
  })

  test('replaces the scheme line and keeps every other line and section', () => {
    const list =
      '[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/adea=old.desktop\n\n[Added Associations]\nx-scheme-handler/adea=old.desktop;\n'
    expect(withDefaultApplication(list, 'x-scheme-handler/adea', 'new.desktop')).toBe(
      '[Default Applications]\ntext/html=firefox.desktop\nx-scheme-handler/adea=new.desktop\n\n[Added Associations]\nx-scheme-handler/adea=old.desktop;\n'
    )
  })

  test('adds the line inside an existing section', () => {
    expect(
      withDefaultApplication(
        '[Default Applications]\ntext/html=f.desktop\n',
        'x-scheme-handler/adea',
        'a.desktop'
      )
    ).toBe('[Default Applications]\nx-scheme-handler/adea=a.desktop\ntext/html=f.desktop\n')
  })
})

describe('the launch argument', () => {
  test('finds only a URL of this scheme', () => {
    expect(openUrlFromArgv(['bun', 'main.js', 'adea-dev://auth/callback?x=1'], 'adea-dev')).toBe(
      'adea-dev://auth/callback?x=1'
    )
    expect(openUrlFromArgv(['bun', 'main.js', 'adea-dev://auth/callback'], 'adea')).toBeUndefined()
    expect(openUrlFromArgv(['bun', 'main.js'], 'adea')).toBeUndefined()
  })
})

describe('the open-url source', () => {
  test('joins the framework event, shaped like it', () => {
    const native = createOpenUrlSource()
    const linux = createOpenUrlSource()
    const seen: unknown[] = []
    const off = withOpenUrlSource(native, linux).on('open-url', (payload) =>
      seen.push(payload)
    ) as () => void
    native.emit('adea://a')
    linux.emit('adea://b')
    off()
    linux.emit('adea://c')
    expect(seen).toEqual([{ data: { url: 'adea://a' } }, { data: { url: 'adea://b' } }])
  })
})

describe('registration', () => {
  test('writes the forwarder, the entry and the default once, and nothing on the next boot', () => {
    const home = tempRoot()
    const dataDir = join(home, 'data')
    const env = { XDG_DATA_HOME: join(home, 'share'), XDG_CONFIG_HOME: join(home, 'config') }
    const input = {
      scheme: 'adea',
      identifier: 'dev.adea.desktop.adea-1234abcd',
      name: 'ADEA',
      dataDir,
      socketPath: join(dataDir, INSTANCE_SOCKET_FILE),
      bunPath: '/app/bin/bun',
      env,
      home,
    }
    const first = registerLinuxUrlScheme(input)
    expect(first.changed).toBe(true)
    const entry = join(
      env.XDG_DATA_HOME,
      'applications',
      'dev.adea.desktop.adea-1234abcd.url-handler.desktop'
    )
    expect(readFileSync(entry, 'utf8')).toContain('MimeType=x-scheme-handler/adea;')
    expect(readFileSync(join(env.XDG_CONFIG_HOME, 'mimeapps.list'), 'utf8')).toContain(
      'x-scheme-handler/adea=dev.adea.desktop.adea-1234abcd.url-handler.desktop'
    )
    expect(statSync(join(dataDir, 'open-url-handler.mjs')).mode & 0o777).toBe(0o600)
    expect(registerLinuxUrlScheme(input).changed).toBe(false)
  })

  test('the forwarder hands a URL to the running shell', async () => {
    const home = tempRoot()
    const dataDir = join(home, 'data')
    const socketPath = join(dataDir, INSTANCE_SOCKET_FILE)
    const opened: string[] = []
    const server = serveInstanceActivation(socketPath, {
      activate: () => {},
      openUrl: (url) => opened.push(url),
    })
    try {
      for (let i = 0; i < 100 && !existsSync(socketPath); i++) await Bun.sleep(10)
      registerLinuxUrlScheme({
        scheme: 'adea',
        identifier: 'x',
        name: 'ADEA',
        dataDir,
        socketPath,
        bunPath: process.execPath,
        env: { XDG_DATA_HOME: join(home, 'share'), XDG_CONFIG_HOME: join(home, 'config') },
        home,
      })
      const run = Bun.spawn([
        process.execPath,
        join(dataDir, 'open-url-handler.mjs'),
        'adea://auth/callback?code=1',
      ])
      expect(await run.exited).toBe(0)
      expect(opened).toEqual(['adea://auth/callback?code=1'])
    } finally {
      server.close()
    }
  })
})
