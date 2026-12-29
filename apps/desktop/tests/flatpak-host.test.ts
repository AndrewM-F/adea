import { describe, expect, test } from 'bun:test'
import {
  findProgram,
  forHost,
  fromHost,
  hostCommand,
  hostFile,
  inFlatpak,
  installedAppPath,
  machinePid,
  outsideEnvironment,
  parseEnvironment,
  toHostPaths,
  toSandboxPath,
} from '../shell/src/flatpak-host'
import { parseHostProcesses } from '../shell/src/dev-runtime/resources/linux-proc-ports'

const APP = '/var/lib/flatpak/app/dev.adea.desktop/x86_64/stable/abc/files'

test('outside a Flatpak nothing changes', () => {
  expect(inFlatpak()).toBe(false)
  expect(forHost('/app/lib/adea/bin/bun')).toBe('/app/lib/adea/bin/bun')
  expect(fromHost('/usr/bin/git')).toBe('/usr/bin/git')
  expect(hostFile('/usr/bin/git')).toBe('/usr/bin/git')
  expect(machinePid()).toBe(process.pid)
})

test('the installation folder comes from the sandbox information', () => {
  const info = `[Application]\nname=dev.adea.desktop\n\n[Instance]\napp-path=${APP}\n`
  expect(installedAppPath(info)).toBe(APP)
  expect(installedAppPath('[Instance]\n')).toBeUndefined()
})

describe('paths', () => {
  test('system folders are under /run/host and everything else has one name', () => {
    expect(toSandboxPath('/usr/bin/git')).toBe('/run/host/usr/bin/git')
    expect(toSandboxPath('/etc')).toBe('/run/host/etc')
    expect(toSandboxPath('/home/a/usr/bin')).toBe('/home/a/usr/bin')
    expect(toSandboxPath('/etcetera')).toBe('/etcetera')
    expect(toSandboxPath('/opt/tool')).toBe('/opt/tool')
  })

  test('the computer gets its own names, in a path, a list and an option', () => {
    expect(toHostPaths('/run/host/usr/bin:/home/a/bin:/run/host/bin', APP)).toBe(
      '/usr/bin:/home/a/bin:/bin'
    )
    expect(toHostPaths('--config=/app/lib/adea/Resources/x.json', APP)).toBe(
      `--config=${APP}/lib/adea/Resources/x.json`
    )
    expect(toHostPaths('/app/lib/adeaX', APP)).toBe('/app/lib/adeaX')
    expect(toHostPaths('/run/hostess/usr', APP)).toBe('/run/hostess/usr')
  })
})

test('Adea reads the environment of the computer, not of its sandbox', () => {
  const env = outsideEnvironment(
    {
      PATH: '/app/bin:/usr/bin',
      XDG_DATA_HOME: '/home/a/.var/app/dev.adea.desktop/data',
      XDG_CONFIG_HOME: '/home/a/.var/app/dev.adea.desktop/config',
      HOST_XDG_CONFIG_HOME: '/home/a/dots',
      XDG_RUNTIME_DIR: '/run/user/1000',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/flatpak/bus',
      container: 'flatpak',
      DISPLAY: ':99.0',
      WAYLAND_DISPLAY: 'wayland-0',
      ADEA_LAUNCH_URL: 'adea://x',
    },
    { PATH: '/home/a/bin:/usr/bin', SHELL: '/usr/bin/fish', DISPLAY: ':1', EXTRA: 'not Adea’s' }
  )
  expect(env).toEqual({
    PATH: '/home/a/bin:/run/host/usr/bin',
    SHELL: '/usr/bin/fish',
    XDG_CONFIG_HOME: '/home/a/dots',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    ADEA_LAUNCH_URL: 'adea://x',
    DISPLAY: ':1',
    WAYLAND_DISPLAY: 'wayland-0',
  })
})

test('an environment listing keeps values with newlines and equals signs', () => {
  expect(parseEnvironment('A=1\0B=x=y\nz\0=bad\0')).toEqual({ A: '1', B: 'x=y\nz' })
})

describe('starting a program on the computer', () => {
  const exists = (path: string) => path === '/run/host/usr/bin/git' || path === '/home/a/bin/codex'
  const start = (argv: string[], attached = true) =>
    hostCommand({
      argv,
      env: {
        PATH: '/home/a/bin:/run/host/usr/bin',
        EDITOR: '/run/host/usr/bin/vi',
        NONE: undefined,
      },
      cwd: '/app/lib/adea/bin',
      attached,
      appPath: APP,
      exists,
    })

  test('it is found on the PATH of the computer and named as the computer names it', () => {
    expect(findProgram('git', '/usr/bin', exists)).toBe('/run/host/usr/bin/git')
    expect(findProgram('git', 'relative:/home/a/bin', exists)).toBeUndefined()
    expect(start(['git', '-C', '/home/a/work', 'status'])).toEqual({
      argv: [
        '/app/libexec/adea-host-spawn',
        `${APP}/lib/adea/bin`,
        'attached',
        '/usr/bin/git',
        '-C',
        '/home/a/work',
        'status',
      ],
      env: { PATH: '/home/a/bin:/usr/bin', EDITOR: '/usr/bin/vi' },
    })
  })

  test('one meant to outlive Adea is not attached, and a missing one is not found', () => {
    expect(start(['codex'], false)?.argv.slice(2)).toEqual(['detached', '/home/a/bin/codex'])
    expect(start(['nope'])).toBeUndefined()
    expect(start([])).toBeUndefined()
  })
})

test('the processes of the computer come from one listing', () => {
  const processes = parseHostProcesses(
    [
      'd./42 /home/a/my site',
      'd./43 ',
      'f./42/fd socket:[900]',
      'f./42/fd socket:[901]',
      'n./42 next-server (v1',
      'n./43 sshd',
      '',
    ].join('\n')
  )
  expect(processes.pids).toEqual([42, 43])
  expect(processes.name(42)).toBe('next-server (v1')
  expect(processes.files(42)).toEqual(['socket:[900]', 'socket:[901]'])
  expect(processes.folder(42)?.toString()).toBe('/home/a/my site')
  expect(processes.folder(43)).toBeUndefined()
  expect(processes.files(43)).toEqual([])
})
