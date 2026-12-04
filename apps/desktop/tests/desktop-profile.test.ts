// The desktop profile (issue #265): a second instance run with ADEA_PROFILE must
// reach its own Herdr Core session and its own credential-store items, while the
// default install keeps every name it has always used.
//
// The pure naming functions are checked directly. The wiring — that the shell's
// modules really take their names from ADEA_PROFILE — is checked in a child Bun
// process per environment, because those names are fixed when a module loads.
// Nothing here reaches a credential store or starts a Herdr Core.
import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'

import {
  activeCoreSessionName,
  assertProfileDataDir,
  coreSessionName,
  credentialServiceName,
  dataDirCoreSessionName,
  DEFAULT_CORE_SESSION,
  defaultDesktopDataDir,
  desktopDataDir,
  DESKTOP_DATA_DIR_ENV,
  DESKTOP_PROFILE_ENV,
  desktopProfileFromEnv,
  isolatedDesktopDataDir,
  DesktopProfileError,
  parseDesktopProfile,
  readsHostSignIns,
} from '../shell/src/desktop-profile'
import { DESKTOP_AUTH_SERVICE } from '../shell/src/desktop-auth-store'
import { VAULT_KEY_SERVICE } from '../shell/src/dev-runtime/vault'
import { ADEA_CORE_SESSION } from '../shell/src/herdr-core/transport'
import { PI_DEVICE_SEED_SERVICE } from '../shell/src/pi-device/identity'

const SHELL_SRC = join(import.meta.dir, '..', 'shell', 'src')

/** The names the shell's modules settle on when loaded under `profile` and `dataDir`. */
function loadedNames(
  profile: string | undefined,
  dataDir?: string
): {
  code: number
  stdout: string
  stderr: string
} {
  const script = `
    const { ADEA_CORE_SESSION } = await import(${JSON.stringify(join(SHELL_SRC, 'herdr-core/transport.ts'))})
    const { VAULT_KEY_SERVICE } = await import(${JSON.stringify(join(SHELL_SRC, 'dev-runtime/vault.ts'))})
    const { PI_DEVICE_SEED_SERVICE } = await import(${JSON.stringify(join(SHELL_SRC, 'pi-device/identity.ts'))})
    const { DESKTOP_AUTH_SERVICE } = await import(${JSON.stringify(join(SHELL_SRC, 'desktop-auth-store.ts'))})
    console.log(JSON.stringify({ ADEA_CORE_SESSION, VAULT_KEY_SERVICE, PI_DEVICE_SEED_SERVICE, DESKTOP_AUTH_SERVICE }))
  `
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== DESKTOP_PROFILE_ENV && key !== DESKTOP_DATA_DIR_ENV)
      env[key] = value
  }
  if (profile !== undefined) env[DESKTOP_PROFILE_ENV] = profile
  if (dataDir !== undefined) env[DESKTOP_DATA_DIR_ENV] = dataDir
  const run = Bun.spawnSync([process.execPath, '-e', script], { env, cwd: SHELL_SRC })
  return { code: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() }
}

test('the loaded modules name what the helper names for this process', () => {
  const profile = desktopProfileFromEnv()
  expect(ADEA_CORE_SESSION).toBe(activeCoreSessionName(profile))
  expect(VAULT_KEY_SERVICE).toBe(credentialServiceName('com.adea.desktop.dev-runtime', profile))
  expect(PI_DEVICE_SEED_SERVICE).toBe(credentialServiceName('com.adea.desktop.pi-device', profile))
  expect(DESKTOP_AUTH_SERVICE).toBe(credentialServiceName('com.adea.desktop', profile))
  expect(desktopProfileFromEnv({ [DESKTOP_PROFILE_ENV]: 'acc' })).toBe('acc')
})

describe('the default install keeps its names', () => {
  test('no profile is the default, and an empty value is no profile', () => {
    expect(parseDesktopProfile(undefined)).toBeNull()
    expect(parseDesktopProfile('')).toBeNull()
  })

  test('the default Herdr Core session and credential services are unchanged', () => {
    expect(DEFAULT_CORE_SESSION).toBe('adea')
    expect(coreSessionName(null)).toBe('adea')
    for (const base of [
      'com.adea.desktop',
      'com.adea.desktop.dev-runtime',
      'com.adea.desktop.pi-device',
    ]) {
      expect(credentialServiceName(base, null)).toBe(base)
    }
  })

  test('the shell modules load the default names without ADEA_PROFILE', () => {
    const run = loadedNames(undefined)
    expect(run.stderr).toBe('')
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      ADEA_CORE_SESSION: 'adea',
      VAULT_KEY_SERVICE: 'com.adea.desktop.dev-runtime',
      PI_DEVICE_SEED_SERVICE: 'com.adea.desktop.pi-device',
      DESKTOP_AUTH_SERVICE: 'com.adea.desktop',
    })
  })
})

describe('a named profile gets its own names', () => {
  test('the session and services carry the profile', () => {
    const profile = parseDesktopProfile('acceptance-1')
    expect(profile).toBe('acceptance-1')
    expect(coreSessionName(profile)).toBe('adea-acceptance-1')
    expect(credentialServiceName('com.adea.desktop.dev-runtime', profile)).toBe(
      'com.adea.desktop.dev-runtime.acceptance-1'
    )
    expect(credentialServiceName('com.adea.desktop.pi-device', profile)).toBe(
      'com.adea.desktop.pi-device.acceptance-1'
    )
    expect(credentialServiceName('com.adea.desktop', profile)).toBe('com.adea.desktop.acceptance-1')
  })

  test('no name of one profile is a name of the default install or of another profile', () => {
    const bases = ['com.adea.desktop', 'com.adea.desktop.dev-runtime', 'com.adea.desktop.pi-device']
    const namesOf = (profile: string | null) => [
      coreSessionName(profile),
      ...bases.map((base) => credentialServiceName(base, profile)),
    ]
    const all = [null, 'a', 'b', 'acceptance'].flatMap(namesOf)
    expect(new Set(all).size).toBe(all.length)
  })

  test('the shell modules load the profile names under ADEA_PROFILE', () => {
    const run = loadedNames('acc')
    expect(run.stderr).toBe('')
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      ADEA_CORE_SESSION: 'adea-acc',
      VAULT_KEY_SERVICE: 'com.adea.desktop.dev-runtime.acc',
      PI_DEVICE_SEED_SERVICE: 'com.adea.desktop.pi-device.acc',
      DESKTOP_AUTH_SERVICE: 'com.adea.desktop.acc',
    })
  })

  test('a profile must bring its own data directory', () => {
    expect(() => assertProfileDataDir('acc', {})).toThrow(DesktopProfileError)
    expect(() => assertProfileDataDir('acc', { ADEA_DATA_DIR: '' })).toThrow('ADEA_DATA_DIR')
    expect(() => assertProfileDataDir('acc', { ADEA_DATA_DIR: '/tmp/acc' })).not.toThrow()
    expect(() => assertProfileDataDir(null, {})).not.toThrow()
  })
})

describe('an isolated data directory gets its own Herdr Core session (adea #272)', () => {
  const HOME = '/Users/a'
  const DEFAULT_DIR = `${HOME}/Library/Application Support/Adea`
  const CERT_DIR = '/private/tmp/adea-live-cert/data'

  test('the default data directory is the one the shell falls back to', () => {
    expect(defaultDesktopDataDir(HOME, 'darwin', {})).toBe(DEFAULT_DIR)
  })

  test('no, an empty or the default data directory keeps the default session', () => {
    for (const env of [
      { HOME },
      { HOME, ADEA_DATA_DIR: '' },
      { HOME, ADEA_DATA_DIR: DEFAULT_DIR },
      { HOME, ADEA_DATA_DIR: `${DEFAULT_DIR}/` },
      { HOME, ADEA_DATA_DIR: `${HOME}/Library/Application Support/../Application Support/Adea` },
    ]) {
      expect(isolatedDesktopDataDir(env, 'darwin')).toBeNull()
      expect(activeCoreSessionName(null, env, 'darwin')).toBe('adea')
    }
  })

  test('another data directory derives a short, stable session of its own', () => {
    const env = { HOME, ADEA_DATA_DIR: CERT_DIR }
    expect(isolatedDesktopDataDir(env, 'darwin')).toBe(CERT_DIR)
    const session = activeCoreSessionName(null, env, 'darwin')
    expect(session).toMatch(/^adea-d[0-9a-f]{12}$/)
    expect(session).toBe(dataDirCoreSessionName(CERT_DIR))
    // The same directory, however it is spelled, reaches the same session.
    expect(activeCoreSessionName(null, { HOME, ADEA_DATA_DIR: `${CERT_DIR}/` })).toBe(session)
    expect(activeCoreSessionName(null, { HOME, ADEA_DATA_DIR: `${CERT_DIR}/../data` })).toBe(
      session
    )
    expect(activeCoreSessionName(null, { HOME, ADEA_DATA_DIR: `${CERT_DIR}-2` })).not.toBe(session)
  })

  test("only the default install and the Adea (Dev) app read other tools' sign-ins", () => {
    // The default install.
    expect(readsHostSignIns(null, { HOME })).toBe(true)
    // An acceptance or certification run beside it never does.
    expect(readsHostSignIns(null, { HOME, ADEA_DATA_DIR: CERT_DIR })).toBe(false)
    expect(readsHostSignIns('acc', { HOME })).toBe(false)
    // The developer app keeps its own data directory but is the developer's own app.
    const live = `${HOME}/Library/Application Support/Adea Live`
    expect(readsHostSignIns(null, { HOME, ADEA_DATA_DIR: live, ADEA_DEVELOPER_APP: '1' })).toBe(
      true
    )
    // A named profile stays isolated even inside the developer app.
    expect(readsHostSignIns('acc', { HOME, ADEA_DATA_DIR: live, ADEA_DEVELOPER_APP: '1' })).toBe(
      false
    )
  })

  test('a profile names its own session whatever the data directory', () => {
    expect(activeCoreSessionName('acc', { HOME, ADEA_DATA_DIR: CERT_DIR }, 'darwin')).toBe(
      'adea-acc'
    )
  })

  test('no profile can take a data directory session', () => {
    const suffix = dataDirCoreSessionName(CERT_DIR).slice('adea-'.length)
    expect(() => parseDesktopProfile(suffix)).toThrow('is reserved')
    expect(() => parseDesktopProfile('d0123456789ab')).toThrow('is reserved')
    // Other names starting with `d` are ordinary profiles.
    expect(parseDesktopProfile('dev')).toBe('dev')
    expect(parseDesktopProfile('d0123456789abc')).toBe('d0123456789abc')
  })

  test('the shell modules load the derived session, and keep the default credential services', () => {
    const run = loadedNames(undefined, CERT_DIR)
    expect(run.stderr).toBe('')
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout)).toEqual({
      ADEA_CORE_SESSION: dataDirCoreSessionName(CERT_DIR),
      VAULT_KEY_SERVICE: 'com.adea.desktop.dev-runtime',
      PI_DEVICE_SEED_SERVICE: 'com.adea.desktop.pi-device',
      DESKTOP_AUTH_SERVICE: 'com.adea.desktop',
    })
  })

  test('the shell modules keep the default session on the default data directory', () => {
    const run = loadedNames(undefined, defaultDesktopDataDir(process.env.HOME ?? '.'))
    expect(run.code).toBe(0)
    expect(JSON.parse(run.stdout).ADEA_CORE_SESSION).toBe('adea')
  })
})

describe('an invalid profile is refused, never coerced', () => {
  test.each(['Acceptance', 'acc_1', 'acc.1', 'acc 1', '-acc', '../acc', 'a'.repeat(33), 'åcc'])(
    '%p is refused',
    (value) => {
      expect(() => parseDesktopProfile(value)).toThrow(DesktopProfileError)
    }
  )

  test.each(['default', 'adea', 'dev-runtime', 'pi-device', 'local-content'])(
    'the reserved %p is refused',
    (value) => {
      // `com.adea.desktop` + `.dev-runtime` would be the default install's vault slot.
      expect(() => parseDesktopProfile(value)).toThrow('is reserved')
    }
  )

  test('the longest valid name is accepted', () => {
    expect(parseDesktopProfile('a'.repeat(32))).toBe('a'.repeat(32))
  })

  test('the shell modules refuse to load under an invalid ADEA_PROFILE', () => {
    const run = loadedNames('Not_Valid')
    expect(run.code).not.toBe(0)
    expect(run.stderr).toContain('ADEA_PROFILE must be')
  })
})

describe('the default data directory per platform', () => {
  test('macOS, Linux and Windows each use their own per-user data location', () => {
    expect(defaultDesktopDataDir('/Users/a', 'darwin', {})).toBe(
      '/Users/a/Library/Application Support/Adea'
    )
    expect(defaultDesktopDataDir('/home/a', 'linux', {})).toBe('/home/a/.local/share/adea')
    expect(defaultDesktopDataDir('C:\\Users\\a', 'win32', {})).toBe(
      'C:\\Users\\a\\AppData\\Local\\Adea'
    )
  })

  test('an absolute XDG_DATA_HOME or LOCALAPPDATA moves it; a relative one is ignored', () => {
    expect(defaultDesktopDataDir('/home/a', 'linux', { XDG_DATA_HOME: '/data/a' })).toBe(
      '/data/a/adea'
    )
    expect(defaultDesktopDataDir('/home/a', 'linux', { XDG_DATA_HOME: 'data' })).toBe(
      '/home/a/.local/share/adea'
    )
    expect(defaultDesktopDataDir('C:\\Users\\a', 'win32', { LOCALAPPDATA: 'D:\\Local' })).toBe(
      'D:\\Local\\Adea'
    )
    expect(defaultDesktopDataDir('C:\\Users\\a', 'win32', { LOCALAPPDATA: 'Local' })).toBe(
      'C:\\Users\\a\\AppData\\Local\\Adea'
    )
    // macOS has no such variable to honour.
    expect(defaultDesktopDataDir('/Users/a', 'darwin', { XDG_DATA_HOME: '/data/a' })).toBe(
      '/Users/a/Library/Application Support/Adea'
    )
  })

  test('a pre-0.144 profile survives a missing or empty platform directory', () => {
    const linuxCurrent = '/home/a/.local/share/adea'
    const linuxLegacy = '/home/a/Library/Application Support/Adea'
    const windowsCurrent = 'C:\\Users\\a\\AppData\\Local\\Adea'
    const windowsLegacy = 'C:\\Users\\a\\Library\\Application Support\\Adea'
    const populatedLegacy =
      (legacy: string) =>
      (path: string): 'unused' | 'populated' =>
        path === legacy ? 'populated' : 'unused'
    expect(defaultDesktopDataDir('/home/a', 'linux', {}, populatedLegacy(linuxLegacy))).toBe(
      linuxLegacy
    )
    expect(defaultDesktopDataDir('C:\\Users\\a', 'win32', {}, populatedLegacy(windowsLegacy))).toBe(
      windowsLegacy
    )
    expect(
      defaultDesktopDataDir(
        '/home/a',
        'linux',
        { XDG_DATA_HOME: '/data/a' },
        populatedLegacy(linuxLegacy)
      )
    ).toBe(linuxLegacy)
    expect(
      defaultDesktopDataDir(
        'C:\\Users\\a',
        'win32',
        { LOCALAPPDATA: 'D:\\Local' },
        populatedLegacy(windowsLegacy)
      )
    ).toBe(windowsLegacy)

    expect(defaultDesktopDataDir('/home/a', 'linux', {}, () => 'unused')).toBe(linuxCurrent)
    expect(defaultDesktopDataDir('/home/a', 'linux', {}, () => 'populated')).toBe(linuxCurrent)
    expect(defaultDesktopDataDir('C:\\Users\\a', 'win32', {}, () => 'populated')).toBe(
      windowsCurrent
    )
    expect(
      defaultDesktopDataDir('/home/a', 'linux', {}, (path) =>
        path === linuxCurrent ? 'unknown' : 'populated'
      )
    ).toBe(linuxCurrent)
    // macOS never moved or probes either directory.
    expect(
      defaultDesktopDataDir('/Users/a', 'darwin', {}, () => {
        throw new Error('unexpected probe')
      })
    ).toBe('/Users/a/Library/Application Support/Adea')
  })

  test('ADEA_DATA_DIR still wins, and an empty one means the default', () => {
    expect(desktopDataDir({ HOME: '/home/a', ADEA_DATA_DIR: '/tmp/iso' }, 'linux')).toBe('/tmp/iso')
    expect(desktopDataDir({ HOME: '/home/a', ADEA_DATA_DIR: '' }, 'linux')).toBe(
      '/home/a/.local/share/adea'
    )
    expect(desktopDataDir({ HOME: '/home/a' }, 'darwin')).toBe(
      '/home/a/Library/Application Support/Adea'
    )
  })

  test('on Linux the default directory keeps the default session, as on macOS', () => {
    const env = { HOME: '/home/a', ADEA_DATA_DIR: '/home/a/.local/share/adea/' }
    expect(isolatedDesktopDataDir(env, 'linux')).toBeNull()
    expect(activeCoreSessionName(null, env, 'linux')).toBe('adea')
    expect(isolatedDesktopDataDir(env, 'darwin')).toBe('/home/a/.local/share/adea')
  })
})
