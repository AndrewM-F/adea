import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ButCliError,
  compareVersions,
  createButCli,
  decodeButBranchList,
  decodeButCommitResult,
  decodeButStatus,
  parseButVersion,
} from '../shell/src/gitbutler/cli'
import {
  classifyChannel,
  detectGitButler,
  gitButlerCandidates,
} from '../shell/src/gitbutler/detect'
import {
  assertAllowedUrl,
  createGitButlerInstaller,
  decodeInstallerInfo,
  FLATPAK_MISSING_MESSAGE,
  flatpakButLauncher,
  flatpakButPath,
  flatpakCandidates,
  GitButlerInstallError,
  installRecordPath,
  upgradeLegacyFlatpakLauncher,
  type FetchLike,
  type RunProcess,
} from '../shell/src/gitbutler/install'
import { writeFakeBut } from './gitbutler-fake-but'

const fixtures = join(import.meta.dir, '..', 'shell', 'src', 'gitbutler', 'fixtures')
const fixture = (name: string) => readFileSync(join(fixtures, `but-0.23.2-${name}`), 'utf8')

const scratch: string[] = []
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'adea-gitbutler-'))
  scratch.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const readLog = (log: string) =>
  readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { cwd: string; args: string[] })

describe('GitButler fixtures (but 0.23.2)', () => {
  test('decode status with two parallel session branches', () => {
    const status = decodeButStatus(JSON.parse(fixture('status-two-branches.json')))
    expect(status.stacks.map((s) => s.branches[0]!.name)).toEqual([
      'feat/session-two',
      'feat/session-one',
    ])
    expect(status.stacks[1]!.branches[0]!.commits[0]!.message).toBe('one')
    expect(status.uncommittedChanges).toEqual([
      { cliId: 'symm', filePath: 'new.txt', changeType: 'added' },
    ])
  })

  test('decode empty and uncommitted status', () => {
    expect(decodeButStatus(JSON.parse(fixture('status-empty.json'))).stacks).toEqual([])
    expect(
      decodeButStatus(JSON.parse(fixture('status-uncommitted.json'))).uncommittedChanges.map(
        (c) => c.filePath
      )
    ).toEqual(['a.txt', 'new.txt'])
  })

  test('decode branch list', () => {
    expect(
      decodeButBranchList(JSON.parse(fixture('branch-list.json'))).applied.map((h) => h.name)
    ).toEqual(['feat/session-two', 'feat/session-one'])
  })

  test('strict decoding rejects drifted shapes with a typed error', () => {
    const drifted = JSON.parse(fixture('status-two-branches.json')) as {
      stacks: { branches: unknown }[]
    }
    drifted.stacks[0]!.branches = 'nope'
    expect(() => decodeButStatus(drifted)).toThrow(ButCliError)
    try {
      decodeButStatus(drifted)
    } catch (error) {
      expect((error as ButCliError).code).toBe('but_bad_json')
    }
  })

  test('commit replies with and without the branch name', () => {
    expect(decodeButCommitResult(JSON.parse(fixture('commit.json')), 'x').branch).toBe(
      'feat/session-one'
    )
    expect(
      decodeButCommitResult(JSON.parse(fixture('commit-existing-branch.json')), 'adea/x')
    ).toEqual({
      commitId: '02ec9e46ae7fa2457ee6745f0275540d154762b9',
      changeId: 'xmowtkrtonsovmqqoqxqsttksxpvkuxt',
      branch: 'adea/x',
    })
    // 0.23.6 sends the branch as null for a commit on an existing branch.
    expect(
      decodeButCommitResult(
        { ...JSON.parse(fixture('commit-existing-branch.json')), branch: null },
        'adea/x'
      ).branch
    ).toBe('adea/x')
    expect(() => decodeButCommitResult({ commitId: 'c', branch: 7 }, 'adea/x')).toThrow(ButCliError)
  })

  test('version parsing and comparison', () => {
    expect(parseButVersion(fixture('version.txt'))).toBe('0.23.2')
    expect(() => parseButVersion('git version 2.0')).toThrow(ButCliError)
    expect(compareVersions('0.23.2', '0.23.0')).toBe(1)
    expect(compareVersions('0.9.0', '0.23.0')).toBe(-1)
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
  })
})

describe('createButCli against a fake but', () => {
  test('argv-only calls with --json first and paths after --', async () => {
    const dir = tempDir()
    const { binary, log } = writeFakeBut(dir)
    const cli = createButCli({ binary })
    expect(await cli.version()).toBe('0.23.2')
    const status = await cli.status(dir)
    expect(status.stacks).toHaveLength(2)
    const result = await cli.commit(dir, 'adea/fix-login', 'Session: fix login; $(rm -rf /)', [
      'src/a.ts',
    ])
    expect(result.branch).toBe('adea/fix-login')
    const calls = readLog(log)
    expect(calls.at(-1)!.args).toEqual([
      '--json',
      'commit',
      '-b',
      'adea/fix-login',
      '-m',
      'Session: fix login; $(rm -rf /)',
      '--',
      'src/a.ts',
    ])
  })

  test('a file name split between two chunks of the reply stays whole', async () => {
    const binary = join(tempDir(), 'but')
    writeFileSync(
      binary,
      `#!/usr/bin/env bun
const { readFileSync } = require('node:fs')
const status = JSON.parse(readFileSync(${JSON.stringify(join(fixtures, 'but-0.23.2-status-uncommitted.json'))}, 'utf8'))
status.uncommittedChanges[0].filePath = 'é.txt'
const bytes = Buffer.from(JSON.stringify(status))
const inside = bytes.indexOf('é') + 1
process.stdout.write(bytes.subarray(0, inside))
setTimeout(() => process.stdout.write(bytes.subarray(inside)), 50)
`
    )
    chmodSync(binary, 0o755)
    const status = await createButCli({ binary }).status(tempDir())
    expect(status.uncommittedChanges[0]!.filePath).toBe('é.txt')
  })

  test('rejects option-like branches and escaping paths before spawning', async () => {
    const dir = tempDir()
    const { binary } = writeFakeBut(dir)
    const cli = createButCli({ binary })
    await expect(cli.commit(dir, '--force', 'm', ['a'])).rejects.toMatchObject({
      code: 'but_invalid_argument',
    })
    await expect(cli.commit(dir, 'ok', 'm', ['../etc/passwd'])).rejects.toMatchObject({
      code: 'but_invalid_argument',
    })
    await expect(cli.commit(dir, 'ok', 'm', ['-rf'])).rejects.toMatchObject({
      code: 'but_invalid_argument',
    })
    await expect(cli.commit(dir, 'ok', 'm', [])).rejects.toMatchObject({
      code: 'but_invalid_argument',
    })
  })

  test('not-a-repo stderr maps to but_not_a_repo', async () => {
    const dir = tempDir()
    const { binary } = writeFakeBut(dir)
    process.env.FAKE_BUT_NOT_REPO = '1'
    try {
      await expect(createButCli({ binary }).status(dir)).rejects.toMatchObject({
        code: 'but_not_a_repo',
      })
    } finally {
      delete process.env.FAKE_BUT_NOT_REPO
    }
  })

  test('missing binary maps to but_not_found', async () => {
    await expect(createButCli({ binary: join(tempDir(), 'nope') }).version()).rejects.toMatchObject(
      {
        code: 'but_not_found',
      }
    )
  })
})

describe('detectGitButler', () => {
  test('finds but on PATH and records the channel', async () => {
    const dir = tempDir()
    const { binary } = writeFakeBut(dir)
    const found = await detectGitButler({ platform: 'darwin', env: { PATH: dir }, home: tempDir() })
    expect(found).toMatchObject({
      state: 'installed',
      path: binary,
      version: '0.23.2',
      channel: 'system',
      supported: true,
    })
  })

  test('adea channel comes from the install record', async () => {
    const dir = tempDir()
    const { binary } = writeFakeBut(dir)
    const data = tempDir()
    writeFileSync(installRecordPath(data), JSON.stringify({ path: binary }))
    const found = await detectGitButler({
      platform: 'darwin',
      env: { PATH: dir },
      home: tempDir(),
      installRecordPath: installRecordPath(data),
    })
    expect(found).toMatchObject({ state: 'installed', channel: 'adea' })
  })

  test('an older but earlier on PATH does not hide a supported one', async () => {
    const old = tempDir()
    const current = tempDir()
    const versions: Record<string, string> = {
      [join(old, 'but')]: 'but 0.22.4',
      [join(current, 'but')]: 'but 0.23.2',
    }
    const found = await detectGitButler({
      platform: 'linux',
      env: { PATH: `${old}:${current}` },
      home: tempDir(),
      exists: (path) => path in versions,
      realpath: (path) => path,
      run: (binary) => Promise.resolve({ exitCode: 0, stdout: versions[binary]!, stderr: '' }),
    })
    expect(found).toMatchObject({
      state: 'installed',
      path: join(current, 'but'),
      version: '0.23.2',
      supported: true,
    })
  })

  test('only an older but is reported as installed and unsupported', async () => {
    const old = tempDir()
    const found = await detectGitButler({
      platform: 'linux',
      env: { PATH: old },
      home: tempDir(),
      exists: (path) => path === join(old, 'but'),
      realpath: (path) => path,
      run: () => Promise.resolve({ exitCode: 0, stdout: 'but 0.22.4', stderr: '' }),
    })
    expect(found).toMatchObject({
      state: 'installed',
      path: join(old, 'but'),
      version: '0.22.4',
      supported: false,
    })
  })

  test('missing when nothing is found', async () => {
    expect(
      await detectGitButler({
        platform: 'darwin',
        env: { PATH: '' },
        home: tempDir(),
        exists: () => false,
      })
    ).toEqual({ state: 'missing' })
  })

  test('Windows is unavailable', async () => {
    expect(await detectGitButler({ platform: 'win32' })).toEqual({
      state: 'unavailable',
      reason: 'unsupported_platform',
    })
  })

  test('candidates cover PATH, ~/.local/bin, brew, the app and /usr/bin', () => {
    const list = gitButlerCandidates({ env: { PATH: '.:tools:/x' }, home: '/h' })
    expect(list).toEqual([
      '/x/but',
      '/h/.local/bin/but',
      '/opt/homebrew/bin/but',
      '/usr/local/bin/but',
      '/home/linuxbrew/.linuxbrew/bin/but',
      '/Applications/GitButler.app/Contents/MacOS/gitbutler-tauri',
      '/usr/bin/but',
    ])
  })

  test('candidates end with the Flathub launcher beside the install record', () => {
    const list = gitButlerCandidates({
      env: { PATH: '' },
      home: '/h',
      installRecordPath: '/d/tools/gitbutler/adea-install.json',
    })
    expect(list.at(-1)).toBe('/d/tools/gitbutler/bin/but')
  })

  test('channel classification', () => {
    expect(
      classifyChannel(
        '/usr/local/bin/but',
        '/Applications/GitButler.app/Contents/MacOS/gitbutler-tauri',
        undefined
      )
    ).toBe('app')
    expect(
      classifyChannel('/opt/homebrew/bin/but', '/opt/homebrew/Caskroom/gitbutler/x/but', undefined)
    ).toBe('brew')
    expect(classifyChannel('/usr/bin/but', '/usr/bin/but', undefined)).toBe('system')
    expect(classifyChannel('/h/.local/bin/but', '/h/.local/bin/but', '/h/.local/bin/but')).toBe(
      'adea'
    )
  })
})

describe('GitButler installer', () => {
  const info = {
    url: 'https://releases.gitbutler.com/installers/latest/macos/aarch64/but-installer',
    size: 4,
    os: 'macos',
    arch: 'aarch64',
  }
  const okFetch =
    (body = new Uint8Array([1, 2, 3, 4])): FetchLike =>
    async (url) =>
      url.startsWith('https://app.gitbutler.com/installers/info/macos/aarch64')
        ? new Response(JSON.stringify(info))
        : new Response(body)

  test('only GitButler hosts over https are allowed', () => {
    expect(() => assertAllowedUrl('https://releases.gitbutler.com/x')).not.toThrow()
    expect(() => assertAllowedUrl('http://releases.gitbutler.com/x')).toThrow(GitButlerInstallError)
    expect(() => assertAllowedUrl('https://evil.example/x')).toThrow(GitButlerInstallError)
    expect(() => assertAllowedUrl('https://releases.gitbutler.com.evil.example/x')).toThrow(
      GitButlerInstallError
    )
    expect(() => decodeInstallerInfo({ ...info, url: 'https://github.com/x' })).toThrow(
      GitButlerInstallError
    )
  })

  test('downloads, codesign-verifies and runs non-interactively at the tested version', async () => {
    const root = tempDir()
    const calls: {
      command: string
      args: readonly string[]
      env: Record<string, string>
      timeoutMs: number
    }[] = []
    const run: RunProcess = async (command, args, options) => {
      calls.push({ command, args, env: options.env, timeoutMs: options.timeoutMs })
      options.onLine?.('Installing GitButler…')
      return { exitCode: 0, output: '' }
    }
    const phases: string[] = []
    const installer = createGitButlerInstaller({
      root,
      fetch: okFetch(),
      run,
      platform: 'darwin',
      arch: 'arm64',
      locate: async () => '/Users/x/.local/bin/but',
      env: { PATH: '/usr/bin', HOME: '/Users/x' },
    })
    expect(await installer.install({ onProgress: (p) => phases.push(p.phase) })).toBe(
      '/Users/x/.local/bin/but'
    )
    expect(calls[0]!.command).toBe('/usr/bin/codesign')
    expect(calls[0]!.args).toEqual(['--verify', '--strict', join(root, 'but-installer')])
    expect(calls[1]!.command).toBe(join(root, 'but-installer'))
    expect(calls[1]!.args).toEqual([])
    expect(calls[1]!.env).toEqual({
      PATH: '/usr/bin',
      HOME: '/Users/x',
      GITBUTLER_NONINTERACTIVE: '1',
      GITBUTLER_VERSION: '0.23.2',
    })
    expect(calls[1]!.timeoutMs).toBe(300_000)
    expect(phases).toContain('installing')
    expect(phases.at(-1)).toBe('done')
    expect(JSON.parse(readFileSync(installRecordPath(root), 'utf8')).path).toBe(
      '/Users/x/.local/bin/but'
    )
  })

  test('a failed signature never runs the installer', async () => {
    const commands: string[] = []
    const installer = createGitButlerInstaller({
      root: tempDir(),
      fetch: okFetch(),
      run: async (command) => {
        commands.push(command)
        return { exitCode: 1, output: 'invalid signature' }
      },
      platform: 'darwin',
      arch: 'arm64',
      locate: async () => undefined,
    })
    await expect(installer.install({})).rejects.toMatchObject({
      code: 'gitbutler_installer_unverified',
    })
    expect(commands).toEqual(['/usr/bin/codesign'])
  })

  test('size mismatch fails closed', async () => {
    const installer = createGitButlerInstaller({
      root: tempDir(),
      fetch: okFetch(new Uint8Array([1, 2])),
      run: async () => ({ exitCode: 0, output: '' }),
      platform: 'darwin',
      arch: 'arm64',
      locate: async () => undefined,
    })
    await expect(installer.install({})).rejects.toMatchObject({
      code: 'gitbutler_installer_unverified',
    })
  })

  describe('Linux: GitButler from Flathub', () => {
    /** A real `flatpak` stand-in: logs its argv, and `run --command=but` answers like `but`. */
    const writeFakeFlatpak = (
      dir: string,
      options: Readonly<{ installExit?: number; version?: string }> = {}
    ) => {
      const binary = join(dir, 'flatpak')
      const log = join(dir, 'flatpak.log')
      writeFileSync(
        binary,
        `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1" in
  --version) echo '${options.version ?? 'Flatpak 1.16.1'}' ;;
  remote-add) exit 0 ;;
  install) echo 'Installing com.gitbutler.gitbutler'; exit ${options.installExit ?? 0} ;;
  run)
    [ "$2" = --command=but ] && [ "$3" = com.gitbutler.gitbutler ] || exit 9
    shift 3
    [ "$1" = --version ] && { cat '${join(fixtures, 'but-0.23.2-version.txt')}'; exit 0; }
    exit 3 ;;
  *) exit 2 ;;
esac
`
      )
      chmodSync(binary, 0o755)
      return { binary, log }
    }
    const detectionOptions = (root: string, home: string) =>
      ({
        platform: 'linux',
        env: { PATH: '' },
        home,
        installRecordPath: installRecordPath(root),
        // This installer fixture owns only its launcher; a real /usr/bin/but
        // on the test host must not replace the installation under test.
        exists: (candidate: string) => candidate === flatpakButPath(root) && existsSync(candidate),
      }) as const
    const locateIn = (root: string, home: string) => async () => {
      const found = await detectGitButler(detectionOptions(root, home))
      return found.state === 'installed' && found.supported ? found.path : undefined
    }

    test('adds Flathub for the user, installs com.gitbutler.gitbutler, and detects its but', async () => {
      const bin = tempDir()
      const root = join(tempDir(), 'tools', 'gitbutler')
      const home = tempDir()
      const { binary, log } = writeFakeFlatpak(bin)
      const seen: string[] = []
      const phases: string[] = []
      const installer = createGitButlerInstaller({
        root,
        fetch: async (url) => {
          seen.push(url)
          return new Response('', { status: 500 })
        },
        platform: 'linux',
        arch: 'x64',
        locate: locateIn(root, home),
        env: { PATH: bin, HOME: home },
      })
      expect((await installer.info()).source).toBe('flathub')
      const path = await installer.install({ onProgress: (p) => phases.push(p.phase) })
      expect(path).toBe(flatpakButPath(root))
      // Flatpak downloads and verifies; Adea itself fetches nothing.
      expect(seen).toEqual([])
      expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
        '--version',
        'remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo',
        'install --user --noninteractive --or-update flathub com.gitbutler.gitbutler',
        'run --command=but com.gitbutler.gitbutler --version',
      ])
      expect(readFileSync(path, 'utf8')).toBe(flatpakButLauncher(binary))
      expect(statSync(path).mode & 0o777).toBe(0o755)
      expect(JSON.parse(readFileSync(installRecordPath(root), 'utf8'))).toMatchObject({
        path,
        source: 'flathub',
        appId: 'com.gitbutler.gitbutler',
      })
      expect(phases.at(-1)).toBe('done')
      // Detection now reports the launcher as Adea's own install.
      expect(await detectGitButler(detectionOptions(root, home))).toMatchObject({
        state: 'installed',
        path,
        version: '0.23.2',
        channel: 'adea',
      })
      rmSync(path)
      expect(await detectGitButler(detectionOptions(root, home))).toEqual({ state: 'missing' })
      writeFileSync(path, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
      expect(await detectGitButler(detectionOptions(root, home))).toEqual({ state: 'missing' })
    })

    test('no flatpak: a clear message, and nothing runs or downloads', async () => {
      const commands: string[] = []
      const seen: string[] = []
      const installer = createGitButlerInstaller({
        root: tempDir(),
        fetch: async (url) => {
          seen.push(url)
          return new Response('')
        },
        run: async (command) => {
          commands.push(command)
          return { exitCode: 0, output: '' }
        },
        exists: () => false,
        platform: 'linux',
        arch: 'arm64',
        locate: async () => undefined,
        env: { PATH: '/usr/bin:/bin', HOME: '/home/x' },
      })
      const failure = installer.install({})
      await expect(failure).rejects.toMatchObject({ code: 'gitbutler_flatpak_missing' })
      await expect(failure).rejects.toThrow(FLATPAK_MISSING_MESSAGE)
      expect(FLATPAK_MISSING_MESSAGE).toContain('flatpak.org/setup')
      expect(commands).toEqual([])
      expect(seen).toEqual([])
    })

    test('a flatpak that does not answer as Flatpak counts as missing', async () => {
      const bin = tempDir()
      writeFakeFlatpak(bin, { version: 'something else' })
      const installer = createGitButlerInstaller({
        root: tempDir(),
        platform: 'linux',
        arch: 'x64',
        locate: async () => undefined,
        env: { PATH: bin, HOME: tempDir() },
        exists: (path) => path === join(bin, 'flatpak'),
      })
      await expect(installer.install({})).rejects.toMatchObject({
        code: 'gitbutler_flatpak_missing',
      })
    })

    test('a failed flatpak install writes no launcher and no record', async () => {
      const bin = tempDir()
      const root = tempDir()
      writeFakeFlatpak(bin, { installExit: 1 })
      const installer = createGitButlerInstaller({
        root,
        platform: 'linux',
        arch: 'x64',
        locate: locateIn(root, tempDir()),
        env: { PATH: bin, HOME: tempDir() },
      })
      await expect(installer.install({})).rejects.toMatchObject({
        code: 'gitbutler_install_failed',
      })
      expect(existsSync(flatpakButPath(root))).toBe(false)
      expect(existsSync(installRecordPath(root))).toBe(false)
    })

    test('the launcher only runs the Flathub app’s but, and refuses an unsafe flatpak path', () => {
      expect(flatpakButLauncher('/usr/bin/flatpak')).toContain(`exec '/usr/bin/flatpak' run "$@"`)
      for (const bad of ['flatpak', "/tmp/it's/flatpak", '/usr/bin/flat\npak'])
        expect(() => flatpakButLauncher(bad)).toThrow(GitButlerInstallError)
    })

    test('grants only the temporary worktree and separate Git common directory', () => {
      const dir = tempDir()
      const git = join(dir, 'git')
      const flatpak = join(dir, 'flatpak')
      const launcher = join(dir, 'but')
      writeFileSync(
        git,
        '#!/bin/sh\ncase "$*" in *show-toplevel*) printf "/tmp/repo with space\\n";; *git-common-dir*) printf "/tmp/main/.git\\n";; esac\n'
      )
      writeFileSync(flatpak, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n')
      writeFileSync(launcher, flatpakButLauncher(flatpak))
      for (const file of [git, flatpak, launcher]) chmodSync(file, 0o755)
      const result = spawnSync(launcher, ['status'], {
        cwd: dir,
        env: { ...process.env, PATH: dir },
        encoding: 'utf8',
      })
      expect(result.status).toBe(0)
      expect(result.stdout.trim().split('\n')).toEqual([
        '<run>',
        '<--filesystem=/tmp/main/.git>',
        '<--filesystem=/tmp/repo with space>',
        '<--command=but>',
        '<com.gitbutler.gitbutler>',
        '<status>',
      ])
    })

    test('refuses ambiguous temporary paths without invoking Flatpak', () => {
      const dir = tempDir()
      const git = join(dir, 'git')
      const flatpak = join(dir, 'flatpak')
      const launcher = join(dir, 'but')
      writeFileSync(git, '#!/bin/sh\nprintf "%s\\n" "$TEST_REPO"\n')
      writeFileSync(flatpak, '#!/bin/sh\necho should-not-run\n')
      writeFileSync(launcher, flatpakButLauncher(flatpak))
      for (const file of [git, flatpak, launcher]) chmodSync(file, 0o755)
      for (const repo of ['/tmp', '/tmp/repo:ro', '/tmp/repo\n', '/tmp/a\nb']) {
        const result = spawnSync(launcher, ['status'], {
          cwd: dir,
          env: { ...process.env, PATH: dir, TEST_REPO: repo },
          encoding: 'utf8',
        })
        expect(result.status).toBe(1)
        expect(result.stderr).toContain('move')
        expect(result.stdout).not.toContain('should-not-run')
      }
    })

    test('upgrades the exact old managed launcher but preserves customized files', () => {
      const root = tempDir()
      const path = flatpakButPath(root)
      const bin = join(root, 'bin')
      mkdirSync(bin)
      const old = `#!/bin/sh\n# Written by ADEA: runs \`but\` from GitButler's Flathub app (com.gitbutler.gitbutler).\nexec '/usr/bin/flatpak' run --command=but com.gitbutler.gitbutler "$@"\n`
      writeFileSync(
        installRecordPath(root),
        JSON.stringify({ path, source: 'flathub', appId: 'com.gitbutler.gitbutler' })
      )
      writeFileSync(path, old)
      chmodSync(path, 0o755)
      upgradeLegacyFlatpakLauncher(root)
      expect(readFileSync(path, 'utf8')).toBe(flatpakButLauncher('/usr/bin/flatpak'))
      writeFileSync(path, `${old}# customized\n`)
      upgradeLegacyFlatpakLauncher(root)
      expect(readFileSync(path, 'utf8')).toBe(`${old}# customized\n`)
    })

    test('flatpak is looked for on PATH, then /usr/bin and /usr/local/bin', () => {
      expect(flatpakCandidates({ PATH: '/a:relative:/b' })).toEqual([
        '/a/flatpak',
        '/b/flatpak',
        '/usr/bin/flatpak',
        '/usr/local/bin/flatpak',
      ])
    })

    test('the consent caption names Flathub on Linux only', async () => {
      const linux = createGitButlerInstaller({
        root: tempDir(),
        platform: 'linux',
        locate: async () => undefined,
      })
      const mac = createGitButlerInstaller({
        root: tempDir(),
        platform: 'darwin',
        locate: async () => undefined,
      })
      expect(await linux.info()).toEqual({ version: '0.23.2', downloadMb: 86, source: 'flathub' })
      expect(await mac.info()).toEqual({ version: '0.23.2', downloadMb: 47, source: 'installer' })
    })

    test('a malformed checksum in the info is refused', () => {
      expect(() => decodeInstallerInfo({ ...info, sha256: 'not-a-sha' })).toThrow(
        GitButlerInstallError
      )
    })
  })

  test('Windows is unsupported', async () => {
    const installer = createGitButlerInstaller({
      root: tempDir(),
      platform: 'win32',
      arch: 'x64',
      locate: async () => undefined,
    })
    await expect(installer.install({})).rejects.toMatchObject({
      code: 'gitbutler_install_unsupported',
    })
  })
})
