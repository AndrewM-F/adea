// The Linux sign-in callback handler (shell/src/url-scheme.ts): the desktop entry, the
// default-application line, and the forwarder that hands the URL to the running shell.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as fs from 'node:fs'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createOpenUrlSource,
  launchUrl,
  openUrlFromArgv,
  registerLinuxUrlScheme,
  registerWindowsUrlScheme,
  urlHandlerDesktopEntry,
  withDefaultApplication,
  withOpenUrlSource,
} from '../shell/src/url-scheme'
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
    // Unquoted, unlike Exec: once the app is removed, desktops ignore the entry it leaves behind.
    expect(entry).toContain('\nTryExec=/home/a b/app/bin/bun\n')
    expect(entry).toContain(
      'Exec="/home/a b/app/bin/bun" --no-env-file --config=/dev/null "/home/a b/data/open-url-handler.mjs" %u\n'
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
    // A Flatpak's start script names it in the environment.
    expect(launchUrl('adea', ['bun'], { ADEA_LAUNCH_URL: 'adea://auth/callback' })).toBe(
      'adea://auth/callback'
    )
    expect(launchUrl('adea', ['bun'], {})).toBeUndefined()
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

  test('the default applications a person chose are flushed before they replace the old list, through a link', () => {
    const home = tempRoot()
    const config = join(home, 'config')
    const dotfile = join(home, 'dotfiles-mimeapps.list')
    mkdirSync(config)
    writeFileSync(dotfile, '[Default Applications]\ntext/html=firefox.desktop\n')
    symlinkSync(dotfile, join(config, 'mimeapps.list'))
    const steps: string[] = []
    const [flush, rename] = [fs.fsyncSync, fs.renameSync]
    const spies = [
      spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
        steps.push('flush')
        flush(fd)
      }),
      spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        steps.push(String(to))
        rename(from, to)
      }),
    ]
    try {
      registerLinuxUrlScheme({
        scheme: 'adea',
        identifier: 'dev.adea.desktop',
        name: 'ADEA',
        dataDir: join(home, 'data'),
        socketPath: join(home, 'data', INSTANCE_SOCKET_FILE),
        bunPath: '/app/bin/bun',
        env: { XDG_DATA_HOME: join(home, 'share'), XDG_CONFIG_HOME: config },
        home,
      })
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
    expect(lstatSync(join(config, 'mimeapps.list')).isSymbolicLink()).toBe(true)
    expect(readFileSync(dotfile, 'utf8')).toContain('text/html=firefox.desktop')
    expect(readFileSync(dotfile, 'utf8')).toContain('x-scheme-handler/adea=')
    expect(steps[steps.indexOf(fs.realpathSync(dotfile)) - 1]).toBe('flush')
  })

  test('the registered command reads no Bun config from the folder it is opened in', async () => {
    const home = tempRoot()
    const dataDir = join(home, 'data')
    const share = join(home, 'share')
    const folder = join(home, 'folder')
    mkdirSync(folder)
    writeFileSync(join(folder, 'bunfig.toml'), 'preload = ["./preload.js"]\n')
    writeFileSync(join(folder, 'preload.js'), "console.log('folder code ran')\n")
    const { desktopEntry } = registerLinuxUrlScheme({
      scheme: 'adea',
      identifier: 'x',
      name: 'ADEA',
      dataDir,
      socketPath: join(dataDir, INSTANCE_SOCKET_FILE),
      bunPath: process.execPath,
      env: { XDG_DATA_HOME: share, XDG_CONFIG_HOME: join(home, 'config') },
      home,
    })
    const entry = readFileSync(join(share, 'applications', desktopEntry), 'utf8')
    const command = /^Exec=(.+) %u$/m.exec(entry)![1]!
    // No app answers and there is no launcher, so the forwarder ends with 1 and says nothing.
    const run = Bun.spawn(['sh', '-c', `${command} adea://auth/callback`], {
      cwd: folder,
      stdout: 'pipe',
    })
    expect(await new Response(run.stdout).text()).toBe('')
    expect(await run.exited).toBe(1)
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

describe('Windows registration', () => {
  test('writes the per-user protocol key once, and nothing while the command is current', () => {
    const dataDir = join(tempRoot(), 'data')
    const keys = new Map<string, string>()
    const reg = (args: readonly string[]): string | undefined => {
      const [verb, key, flag, ...rest] = args
      const name = flag === '/ve' ? '(Default)' : rest[0]!
      if (verb === 'add') {
        keys.set(`${key}|${name}`, flag === '/ve' ? rest[1]! : rest[2]!)
        return ''
      }
      const value = keys.get(`${key}|${name}`)
      return value === undefined ? undefined : `${key}\n    ${name}    REG_SZ    ${value}\n`
    }
    const input = {
      scheme: 'adea',
      name: 'ADEA',
      dataDir,
      socketPath: '\\\\.\\pipe\\adea-0123456789abcdef',
      bunPath: 'C:\\Adea\\bin\\bun.exe',
      reg,
    }
    expect(registerWindowsUrlScheme(input).changed).toBe(true)
    const command = keys.get('HKCU\\Software\\Classes\\adea\\shell\\open\\command|(Default)')
    const config = join(dataDir, 'open-url-handler.bunfig.toml')
    expect(command).toBe(
      `"C:\\Adea\\bin\\bun.exe" "--no-env-file" "--config=${config}" "${join(dataDir, 'open-url-handler.mjs')}" "%1"`
    )
    expect(readFileSync(config, 'utf8')).toBe('')
    expect(keys.get('HKCU\\Software\\Classes\\adea|URL Protocol')).toBe('')
    expect(registerWindowsUrlScheme(input).changed).toBe(false)
  })

  test('a refused write throws', () => {
    expect(() =>
      registerWindowsUrlScheme({
        scheme: 'adea',
        name: 'ADEA',
        dataDir: join(tempRoot(), 'data'),
        socketPath: 'x',
        bunPath: 'bun.exe',
        reg: () => undefined,
      })
    ).toThrow(/reg refused/)
  })
})
