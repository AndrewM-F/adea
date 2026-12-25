// adea#336 (windows11): git was on PATH, yet `dev.worktree.create` answered "Executable not found
// in $PATH: \"git\"" and `dev.git.status` ENOENT. Windows spells the variable `Path`; a copied
// environment keeps that spelling, so `env.PATH` read undefined and git was handed the POSIX
// default. Every PATH read now goes through one case-insensitive lookup with Windows' `;`.
import { describe, expect, test } from 'bun:test'

import {
  childEnvPath,
  envHome,
  envPath,
  executableCandidates,
  joinPathList,
  splitPathList,
  windowsSystemEnv,
  withPath,
} from '../shell/src/env-path'
import { gitChildEnv, resolveCliExecutable } from '../shell/src/dev-runtime/worktrees/git-run'
import { installedServiceClis } from '../shell/src/service-clis'

const WINDOWS_PATH = 'C:\\Program Files\\Git\\cmd;C:\\Windows\\system32;;C:\\Windows'
/** A Windows environment as a copy of it looks: `Path`, never `PATH`. */
const windowsEnv = {
  Path: WINDOWS_PATH,
  PATHEXT: '.COM;.EXE;.BAT;.CMD',
  SystemRoot: 'C:\\Windows',
  USERPROFILE: 'C:\\Users\\a',
  TEMP: 'C:\\Users\\a\\AppData\\Local\\Temp',
}

describe('PATH on Windows (adea#336)', () => {
  test('`Path` is read whatever its case, and split on `;`', () => {
    expect(envPath(windowsEnv, 'win32')).toBe(WINDOWS_PATH)
    expect(envPath({ path: 'C:\\x' }, 'win32')).toBe('C:\\x')
    expect(splitPathList(WINDOWS_PATH, 'win32')).toEqual([
      'C:\\Program Files\\Git\\cmd',
      'C:\\Windows\\system32',
      'C:\\Windows',
    ])
    expect(splitPathList('"C:\\Quoted Dir";C:\\b', 'win32')).toEqual(['C:\\Quoted Dir', 'C:\\b'])
    expect(joinPathList(['C:\\a', undefined, '', 'C:\\b'], 'win32')).toBe('C:\\a;C:\\b')
  })

  test('POSIX stays case-sensitive and `:`-separated', () => {
    expect(envPath({ Path: '/usr/bin' }, 'linux')).toBeUndefined()
    expect(envPath({ PATH: '/usr/bin:/bin' }, 'darwin')).toBe('/usr/bin:/bin')
    expect(splitPathList('/a::/b', 'linux')).toEqual(['/a', '/b'])
    expect(childEnvPath({}, 'darwin')).toBe('/usr/bin:/bin:/usr/sbin:/sbin')
  })

  test('a Windows child never gets the POSIX default PATH', () => {
    expect(childEnvPath(windowsEnv, 'win32')).toBe(WINDOWS_PATH)
    expect(childEnvPath({ SystemRoot: 'D:\\Win' }, 'win32')).toBe(
      'D:\\Win\\System32;D:\\Win;D:\\Win\\System32\\Wbem'
    )
  })

  test('git gets the Windows PATH, a real home and the system variables', () => {
    const env = gitChildEnv(windowsEnv, 'win32')
    expect(env.PATH).toBe(WINDOWS_PATH)
    expect(env.HOME).toBe('C:\\Users\\a')
    expect(env.SystemRoot).toBe('C:\\Windows')
    expect(env.PATHEXT).toBe('.COM;.EXE;.BAT;.CMD')
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    // One PATH key only: a second spelling would leave the child to pick one.
    expect(Object.keys(env).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['PATH'])
    expect(gitChildEnv({ PATH: '/usr/bin', HOME: '/home/a' }, 'linux')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/a',
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    })
  })

  test('git, gh and glab children learn where the person signed in, and nothing else', () => {
    const signIns = {
      SSH_AUTH_SOCK: '/run/user/1000/keyring/ssh',
      XDG_CONFIG_HOME: '/home/a/.settings',
      GH_CONFIG_DIR: '/home/a/gh',
      GLAB_CONFIG_DIR: '/home/a/glab',
    }
    const env = { PATH: '/usr/bin', HOME: '/home/a' }
    expect(gitChildEnv({ ...env, ...signIns, GH_TOKEN: 'not-this' }, 'linux')).toEqual({
      ...gitChildEnv(env, 'linux'),
      ...signIns,
    })
  })

  test('git reaches the SSH agent that holds the key a push or a signed commit needs', () => {
    const env = { PATH: '/usr/bin', HOME: '/home/a', SSH_AUTH_SOCK: '/run/agent.sock' }
    expect(gitChildEnv(env, 'darwin').SSH_AUTH_SOCK).toBe('/run/agent.sock')
  })

  test('git reads the identity and the signing keys of a person who moved those folders', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/a',
      XDG_CONFIG_HOME: '/home/a/dotfiles',
      GNUPGHOME: '/home/a/keys',
      SECRET_TOKEN: 'never passed on',
    }
    expect(gitChildEnv(env, 'linux')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/a',
      XDG_CONFIG_HOME: '/home/a/dotfiles',
      GNUPGHOME: '/home/a/keys',
      LC_ALL: 'C',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    })
  })

  test('a CLI on the Windows PATH is found as name.exe', () => {
    const present = new Set(['C:\\Program Files\\GitHub CLI\\gh.exe'])
    const env = { ...windowsEnv, Path: `${WINDOWS_PATH};C:\\Program Files\\GitHub CLI` }
    expect(resolveCliExecutable('gh', env, 'win32', (path) => present.has(path))).toBe(
      'C:\\Program Files\\GitHub CLI\\gh.exe'
    )
    expect(resolveCliExecutable('glab', env, 'win32', (path) => present.has(path))).toBeNull()
    expect(executableCandidates('C:\\bin', 'git.exe', {}, 'win32')).toEqual(['C:\\bin\\git.exe'])
    expect(executableCandidates('C:\\bin', 'git', { PATHEXT: '.EXE;.CMD' }, 'win32')).toEqual([
      'C:\\bin\\git.exe',
      'C:\\bin\\git.cmd',
    ])
    expect(executableCandidates('/usr/bin', 'git', {}, 'linux')).toEqual(['/usr/bin/git'])
  })

  test('a child environment built from a copy keeps one PATH key', () => {
    const merged = withPath({ ...windowsEnv, PATH: 'stale' }, 'C:\\tool;C:\\Windows', 'win32')
    expect(Object.keys(merged).filter((key) => key.toUpperCase() === 'PATH')).toEqual(['Path'])
    expect(merged.Path).toBe('C:\\tool;C:\\Windows')
    expect(withPath({ PATH: '/a', Path: 'kept' }, '/b', 'linux')).toEqual({
      PATH: '/b',
      Path: 'kept',
    })
  })

  test('home and system variables come from their Windows names', () => {
    expect(envHome(windowsEnv, 'win32')).toBe('C:\\Users\\a')
    expect(envHome({ USERPROFILE: 'C:\\Users\\a' }, 'linux')).toBeUndefined()
    expect(windowsSystemEnv({ systemroot: 'C:\\Windows' }, 'win32')).toEqual({
      SystemRoot: 'C:\\Windows',
    })
    expect(windowsSystemEnv(windowsEnv, 'darwin')).toEqual({})
  })

  test('Settings › Connections finds git.exe on the Windows PATH', () => {
    const present = new Set(['C:\\Program Files\\Git\\cmd\\git.exe'])
    expect(
      installedServiceClis({
        path: WINDOWS_PATH,
        home: 'C:\\Users\\a',
        platform: 'win32',
        isFile: (path) => present.has(path),
      })
    ).toEqual([{ id: 'git', label: 'Git', command: 'git' }])
  })
})
