// adea#330: the per-machine prerequisite service and its Git, GitButler and Docker Sandboxes
// providers, with deterministic fakes for the machine (facts, files, processes): every state,
// every failure path, parallel jobs, cancel, retry, defer, and never a silent ready.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  decodeHostPrerequisiteReport,
  type GitButlerState,
  type PrerequisiteId,
} from '../../../packages/types/src/dev-runtime'
import { whileUnreadable } from './fs-faults'
import type { GitButlerHost } from '../shell/src/gitbutler/host'
import { GitButlerInstallError, type RunProcess } from '../shell/src/gitbutler/install'
import {
  classifySbxRefusal,
  createDockerSandboxesProvider,
  sandboxSupport,
} from '../shell/src/prerequisites/docker-sandboxes'
import { createGitProvider, linuxGitCommand } from '../shell/src/prerequisites/git'
import { createGitButlerProvider, gitButlerProbe } from '../shell/src/prerequisites/gitbutler'
import {
  macosMajorFromKernel,
  parseOsRelease,
  windowsBuildFromRelease,
  type FileProbe,
  type HostFacts,
} from '../shell/src/prerequisites/host'
import {
  PrerequisiteInstallError,
  type InstallContext,
  type InstallResult,
  type PrerequisiteProvider,
  type ProbeResult,
} from '../shell/src/prerequisites/provider'
import {
  createPrerequisiteService,
  fileDeferralStore,
  PrerequisiteServiceError,
  type DeferralStore,
} from '../shell/src/prerequisites/service'
import { registerPrerequisitesRuntime } from '../shell/src/dev-runtime/prerequisites/register'
import { gitChildEnv, resolveGitExecutable } from '../shell/src/dev-runtime/worktrees/git-run'

const mac: HostFacts = {
  platform: 'darwin',
  arch: 'arm64',
  macosMajor: 15,
  env: { PATH: '/usr/bin:/bin' },
  home: '/home/me',
}
const linux = (id = 'ubuntu', versionId = '24.04', arch = 'x64'): HostFacts => ({
  platform: 'linux',
  arch,
  linux: { id, idLike: id === 'ubuntu' ? ['debian'] : [], versionId },
  env: { PATH: '/usr/bin:/bin' },
  home: '/home/me',
})
const windows = (build = 22631, arch = 'x64'): HostFacts => ({
  platform: 'win32',
  arch,
  windowsBuild: build,
  env: { PATH: 'C:\\Windows', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
  home: 'C:\\Users\\me',
})

function files(present: readonly string[], readWrite: readonly string[] = present): FileProbe {
  return {
    exists: (path) => present.includes(path),
    readWrite: (path) => readWrite.includes(path),
  }
}

type Call = { command: string; args: readonly string[]; env: Record<string, string> }
/** A process runner answering from a table keyed by `command args...`; unknown commands throw. */
function runner(
  answers: Record<string, { exitCode: number; output?: string } | Error>,
  calls: Call[] = []
): RunProcess {
  return async (command, args, options) => {
    calls.push({ command, args, env: options.env })
    const answer = answers[[command, ...args].join(' ')]
    if (answer === undefined) throw new Error(`unexpected ${command} ${args.join(' ')}`)
    if (answer instanceof Error) throw answer
    for (const line of (answer.output ?? '').split('\n')) if (line) options.onLine?.(line)
    return { exitCode: answer.exitCode, output: answer.output ?? '' }
  }
}

const context = (signal = new AbortController().signal): InstallContext & { seen: string[] } => {
  const seen: string[] = []
  return { signal, progress: (update) => seen.push(update.phase), seen }
}

const memoryDeferrals = (): DeferralStore & { value: Set<PrerequisiteId> } => {
  const store = {
    value: new Set<PrerequisiteId>(),
    read: () => new Set(store.value),
    write: (next: ReadonlySet<PrerequisiteId>) => {
      store.value = new Set(next)
    },
  }
  return store
}

describe('host facts', () => {
  test('reads macOS, Windows and Linux versions', () => {
    expect(macosMajorFromKernel('25.0.0')).toBe(26)
    expect(macosMajorFromKernel('24.1.0')).toBe(15)
    expect(macosMajorFromKernel('23.0.0')).toBe(14)
    expect(macosMajorFromKernel('19.6.0')).toBeUndefined()
    expect(windowsBuildFromRelease('10.0.22631')).toBe(22631)
    expect(parseOsRelease('ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n')).toEqual({
      id: 'ubuntu',
      idLike: ['debian'],
      versionId: '24.04',
    })
    expect(parseOsRelease('ID=arch\n')).toEqual({ id: 'arch', idLike: [] })
    expect(parseOsRelease('NAME=x')).toBeUndefined()
  })
})

describe('Git provider', () => {
  test('ready with a supported version', async () => {
    const git = createGitProvider({
      facts: linux(),
      files: files(['/usr/bin/git']),
      run: runner({ '/usr/bin/git --version': { exitCode: 0, output: 'git version 2.43.0\n' } }),
    })
    expect(await git.probe(false)).toEqual({
      state: 'ready',
      version: '2.43.0',
      install: { available: false },
    })
  })

  test('older than the minimum is missing (outdated)', async () => {
    const git = createGitProvider({
      facts: linux('arch', '', 'x64'),
      files: files(['/usr/bin/git']),
      run: runner({ '/usr/bin/git --version': { exitCode: 0, output: 'git version 2.20.1' } }),
    })
    const found = await git.probe(false)
    expect(found.state).toBe('missing')
    expect(found.reason).toBe('outdated')
    expect(found.version).toBe('2.20.1')
  })

  test('a Git that does not answer is failed, not ready', async () => {
    const git = createGitProvider({
      facts: linux(),
      files: files(['/usr/bin/git']),
      run: runner({ '/usr/bin/git --version': { exitCode: 1 } }),
    })
    expect((await git.probe(false)).state).toBe('failed')
  })

  test("macOS skips a Homebrew git without its execute bit and checks Apple's git", async () => {
    // A broken keg (git 0644): the shell runs /usr/bin/git, and the check must too.
    const git = createGitProvider({
      facts: mac,
      files: {
        exists: (path) => ['/opt/homebrew/bin/git', '/usr/bin/git'].includes(path),
        executable: (path) => path === '/usr/bin/git',
        readWrite: () => false,
      },
      run: runner({
        '/usr/bin/xcode-select -p': { exitCode: 0, output: '/Library/Developer/CommandLineTools' },
        '/usr/bin/git --version': { exitCode: 0, output: 'git version 2.54.0 (Apple Git-157)' },
      }),
    })
    expect(await git.probe(false)).toMatchObject({ state: 'ready', version: '2.54.0' })
  })

  test('Linux shows the package-manager command and never installs', async () => {
    const git = createGitProvider({ facts: linux(), files: files([]), run: runner({}) })
    expect(await git.probe(false)).toEqual({
      state: 'missing',
      reason: 'not_installed',
      install: {
        available: false,
        source: 'manual',
        command: 'sudo apt install git',
        docsUrl: 'https://git-scm.com/downloads',
      },
    })
    expect(linuxGitCommand(linux('arch'))).toBe('sudo pacman -S git')
    expect(linuxGitCommand(linux('fedora'))).toBe('sudo dnf install git')
    expect(linuxGitCommand(linux('nixos'))).toBeUndefined()
    await expect(git.install(context())).rejects.toBeInstanceOf(PrerequisiteInstallError)
  })

  test("macOS never runs Apple's git shim without the Command Line Tools", async () => {
    const calls: Call[] = []
    const git = createGitProvider({
      facts: mac,
      files: files(['/usr/bin/git']),
      run: runner({ '/usr/bin/xcode-select -p': { exitCode: 2 } }, calls),
    })
    const found = await git.probe(false)
    expect(found).toMatchObject({
      state: 'missing',
      install: { available: true, source: 'xcode-clt' },
    })
    expect(calls.map((call) => call.command)).toEqual(['/usr/bin/xcode-select'])
  })

  test("macOS prefers Homebrew's git over the shim", async () => {
    const git = createGitProvider({
      facts: { ...mac, env: { PATH: '/usr/bin:/opt/homebrew/bin' } },
      files: files(['/usr/bin/git', '/opt/homebrew/bin/git']),
      run: runner({
        '/opt/homebrew/bin/git --version': { exitCode: 0, output: 'git version 2.47.1' },
      }),
    })
    expect((await git.probe(false)).state).toBe('ready')
  })

  test('macOS install hands off to Apple’s installer', async () => {
    const git = createGitProvider({
      facts: mac,
      files: files([]),
      run: runner({ '/usr/bin/xcode-select --install': { exitCode: 0 } }),
    })
    expect(await git.install(context())).toBe('handed_off')
  })

  test('Windows installs with winget, silently and non-interactively', async () => {
    const calls: Call[] = []
    const winget = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps/winget.exe'
    const facts = windows()
    const probe = files([winget])
    const git = createGitProvider({
      facts,
      files: probe,
      run: async (command, args, options) => {
        calls.push({ command, args, env: options.env })
        return { exitCode: 0, output: '' }
      },
    })
    expect((await git.probe(false)).install).toMatchObject({ available: true, source: 'winget' })
    expect(await git.install(context())).toBe('installed')
    const install = calls.find((call) => call.args[0] === 'install')!
    expect(install.command).toBe(winget)
    expect(install.args).toEqual([
      'install',
      '--id',
      'Git.Git',
      '--exact',
      '--source',
      'winget',
      '--silent',
      '--disable-interactivity',
      '--accept-package-agreements',
      '--accept-source-agreements',
    ])
  })

  // #336 Q29: the check found git where the runner never looked, and read Ready while every git
  // child failed. Both now search the same way and run git with the same environment.
  test('Windows: the check finds the git the runner runs, and probes it with the runner env', async () => {
    const facts: HostFacts = {
      ...windows(),
      env: {
        Path: 'C:\\Windows',
        ProgramFiles: 'C:\\Program Files',
        SystemRoot: 'C:\\Windows',
        USERPROFILE: 'C:\\Users\\me',
      },
    }
    const gitExe = 'C:\\Program Files\\Git\\cmd\\git.exe'
    const calls: Call[] = []
    const git = createGitProvider({
      facts,
      files: files([gitExe]),
      run: runner(
        { [`${gitExe} --version`]: { exitCode: 0, output: 'git version 2.47.1.windows.1' } },
        calls
      ),
    })
    expect((await git.probe(false)).state).toBe('ready')
    expect(resolveGitExecutable(facts.env, 'win32', (path) => path === gitExe)).toBe(gitExe)
    expect(calls[0]!.env).toEqual(gitChildEnv(facts.env, 'win32'))
    expect(calls[0]!.env.PATH).toBe('C:\\Windows')
  })

  test('a failing winget is a failed install with its last lines', async () => {
    const winget = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps/winget.exe'
    const git = createGitProvider({
      facts: windows(),
      files: files([winget]),
      run: async (_command, args) =>
        args[0] === 'install'
          ? { exitCode: 5, output: 'one\ntwo\nNo package found' }
          : { exitCode: 0, output: '' },
    })
    await expect(git.install(context())).rejects.toMatchObject({
      code: 'install_failed',
      message: expect.stringContaining('No package found'),
    })
  })
})

describe('Docker Sandboxes provider', () => {
  test("Docker's support matrix", () => {
    expect(sandboxSupport(mac, files([]))).toEqual({ supported: true })
    expect(sandboxSupport({ ...mac, arch: 'x64' }, files([]))).toMatchObject({
      reason: 'architecture',
    })
    expect(sandboxSupport({ ...mac, macosMajor: 13 }, files([]))).toMatchObject({
      reason: 'os_version',
    })
    expect(sandboxSupport(windows(), files([]))).toEqual({ supported: true })
    expect(sandboxSupport(windows(19045), files([]))).toMatchObject({ reason: 'os_version' })
    expect(sandboxSupport(windows(22631, 'arm64'), files([]))).toMatchObject({
      reason: 'architecture',
    })
    expect(sandboxSupport(linux(), files(['/dev/kvm']))).toEqual({ supported: true })
    expect(sandboxSupport(linux(), files([]))).toMatchObject({ reason: 'virtualization' })
    expect(sandboxSupport(linux('ubuntu', '24.04', 'ia32'), files(['/dev/kvm']))).toMatchObject({
      reason: 'architecture',
    })
    expect(
      sandboxSupport({ ...mac, platform: 'freebsd' as NodeJS.Platform }, files([]))
    ).toMatchObject({ reason: 'platform' })
  })

  test('unsupported machines are unsupported, never offered an install', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: { ...mac, macosMajor: 13 },
      files: files([]),
      run: runner({}),
    })
    expect(await sbx.probe(false)).toMatchObject({
      state: 'unsupported',
      reason: 'os_version',
      install: { available: false },
    })
  })

  test('Linux outside Ubuntu is never unsupported: missing sbx is missing, Arch gets the AUR', async () => {
    const arch = createDockerSandboxesProvider({
      facts: linux('arch', ''),
      files: files(['/dev/kvm']),
      run: runner({}),
    })
    expect(await arch.probe(false)).toMatchObject({
      state: 'missing',
      reason: 'not_installed',
      install: { available: false, source: 'manual', command: 'yay -S docker-sbx' },
    })
    const fedora = createDockerSandboxesProvider({
      facts: linux('fedora', '41'),
      files: files(['/dev/kvm']),
      run: runner({}),
    })
    const found = await fedora.probe(false)
    expect(found).toMatchObject({ state: 'missing', reason: 'not_installed' })
    expect(found.install.command).toBeUndefined()
  })

  test('Arch with sbx and KVM is ready, like any supported host', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: linux('arch', ''),
      files: files(['/dev/kvm', '/usr/bin/sbx']),
      run: runner({
        '/usr/bin/sbx version': { exitCode: 0, output: 'Version: v0.55.0' },
        '/usr/bin/sbx ls --json --no-input': { exitCode: 0, output: '[]' },
      }),
    })
    expect(await sbx.probe(false)).toMatchObject({ state: 'ready', version: '0.55.0' })
  })

  test('sbx older than 0.55.0 is outdated', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: linux(),
      files: files(['/dev/kvm', '/usr/bin/sbx']),
      run: runner({ '/usr/bin/sbx version': { exitCode: 0, output: 'Version: v0.54.0' } }),
    })
    expect(await sbx.probe(false)).toMatchObject({ state: 'missing', reason: 'outdated' })
  })

  test("Ubuntu 24.04 shows Docker's apt commands and never runs them", async () => {
    const sbx = createDockerSandboxesProvider({
      facts: linux(),
      files: files(['/dev/kvm']),
      run: runner({}),
    })
    const found = await sbx.probe(false)
    expect(found).toMatchObject({
      state: 'missing',
      install: { available: false, source: 'manual' },
    })
    expect(found.install.command).toContain('sudo apt install docker-sbx')
  })

  test('an installed sbx on Linux without KVM access needs the kvm group', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: linux('arch', ''),
      files: files(['/dev/kvm', '/usr/bin/sbx'], []),
      run: runner({ '/usr/bin/sbx version': { exitCode: 0, output: 'sbx version 0.55.0' } }),
    })
    expect(await sbx.probe(false)).toMatchObject({
      state: 'action_required',
      reason: 'permission',
      version: '0.55.0',
      install: { command: 'sudo usermod -aG kvm $USER' },
    })
  })

  test('signed in and answering is ready', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: mac,
      files: files(['/usr/bin/sbx']),
      run: runner({
        '/usr/bin/sbx version': { exitCode: 0, output: 'Version: v0.55.0' },
        '/usr/bin/sbx ls --json --no-input': { exitCode: 0, output: '[]' },
      }),
    })
    expect(await sbx.probe(false)).toEqual({
      state: 'ready',
      version: '0.55.0',
      install: { available: false },
    })
  })

  test('not signed in asks for sbx login', async () => {
    const sbx = createDockerSandboxesProvider({
      facts: mac,
      files: files(['/usr/bin/sbx']),
      run: runner({
        '/usr/bin/sbx version': { exitCode: 0, output: '0.55.0' },
        '/usr/bin/sbx ls --json --no-input': {
          exitCode: 1,
          output: 'error: not logged in, run sbx login',
        },
      }),
    })
    expect(await sbx.probe(false)).toMatchObject({
      state: 'action_required',
      reason: 'sign_in',
      install: { available: false, command: 'sbx login' },
    })
  })

  test('refusals are classified, unknown ones fail', () => {
    expect(classifySbxRefusal('Unauthorized', 'darwin').reason).toBe('sign_in')
    expect(classifySbxRefusal('error: the OS keychain is locked', 'linux')).toMatchObject({
      state: 'action_required',
      message: 'Unlock your login keyring to use Docker Sandboxes.',
    })
    expect(classifySbxRefusal('Windows Hypervisor Platform is off', 'win32')).toMatchObject({
      reason: 'permission',
      command: expect.stringContaining('HypervisorPlatform'),
    })
    expect(classifySbxRefusal('/dev/kvm: permission denied', 'linux').command).toBe(
      'sudo usermod -aG kvm $USER'
    )
    expect(classifySbxRefusal('panic', 'linux')).toMatchObject({
      state: 'failed',
      reason: 'probe_failed',
    })
  })

  test('older sbx is outdated and upgrades through Homebrew', async () => {
    const calls: Call[] = []
    const sbx = createDockerSandboxesProvider({
      facts: { ...mac, env: { PATH: '/opt/homebrew/bin' } },
      files: files(['/opt/homebrew/bin/sbx', '/opt/homebrew/bin/brew']),
      run: runner(
        {
          '/opt/homebrew/bin/sbx version': { exitCode: 0, output: '0.30.0' },
          '/opt/homebrew/bin/brew trust docker/tap': { exitCode: 0 },
          '/opt/homebrew/bin/brew upgrade docker/tap/sbx': { exitCode: 0, output: 'done' },
        },
        calls
      ),
    })
    expect(await sbx.probe(false)).toMatchObject({
      state: 'missing',
      reason: 'outdated',
      install: { available: true, source: 'homebrew' },
    })
    const ctx = context()
    expect(await sbx.install(ctx)).toBe('installed')
    const brewCalls = calls.filter((call) => call.command.endsWith('brew'))
    expect(brewCalls.map((call) => call.args.join(' '))).toEqual([
      'trust docker/tap',
      'upgrade docker/tap/sbx',
    ])
    // Homebrew's analytics stay off for what ADEA runs.
    expect(brewCalls[0]!.env.HOMEBREW_NO_ANALYTICS).toBe('1')
    expect(ctx.seen).toContain('installing')
  })

  test('a Homebrew without tap trust still installs; other trust failures stop', async () => {
    const answers = (trust: { exitCode: number; output: string }) =>
      runner({
        '/opt/homebrew/bin/brew trust docker/tap': trust,
        '/opt/homebrew/bin/brew install docker/tap/sbx': { exitCode: 0 },
      })
    const facts = { ...mac, env: { PATH: '/opt/homebrew/bin' } }
    const probe = files(['/opt/homebrew/bin/brew'])
    const old = createDockerSandboxesProvider({
      facts,
      files: probe,
      run: answers({ exitCode: 1, output: 'Error: Unknown command: trust' }),
    })
    expect(await old.install(context())).toBe('installed')
    const refused = createDockerSandboxesProvider({
      facts,
      files: probe,
      run: answers({ exitCode: 1, output: 'Error: tap not found' }),
    })
    await expect(refused.install(context())).rejects.toMatchObject({ code: 'install_failed' })
  })

  test('without Homebrew a Mac gets the command, not an install', async () => {
    const sbx = createDockerSandboxesProvider({ facts: mac, files: files([]), run: runner({}) })
    expect((await sbx.probe(false)).install).toMatchObject({
      available: false,
      command: 'brew install docker/tap/sbx',
    })
  })

  test('Windows finds sbx in its own install folder before PATH knows it', async () => {
    const sbx = 'C:\\Users\\me\\AppData\\Local\\DockerSandboxes\\bin/sbx.exe'
    const provider = createDockerSandboxesProvider({
      facts: windows(),
      files: files([sbx]),
      run: runner({
        [`${sbx} version`]: { exitCode: 0, output: 'sbx version: v0.55.0' },
        [`${sbx} ls --json --no-input`]: { exitCode: 0, output: '{"sandboxes":[]}' },
      }),
    })
    expect(await provider.probe(false)).toMatchObject({ state: 'ready', version: '0.55.0' })
  })

  test('Windows installs Docker.sbx with winget; timeouts and cancels map through', async () => {
    const winget = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps/winget.exe'
    const make = (answer: Error | { exitCode: number }) =>
      createDockerSandboxesProvider({
        facts: windows(),
        files: files([winget]),
        run: async (_command, args) => {
          if (args[0] === 'install') {
            if (answer instanceof Error) throw answer
            return { exitCode: answer.exitCode, output: '' }
          }
          throw new Error('not found')
        },
      })
    expect(await make({ exitCode: 0 }).install(context())).toBe('installed')
    await expect(
      make(new GitButlerInstallError('gitbutler_install_timeout', 'slow')).install(context())
    ).rejects.toMatchObject({ code: 'install_timeout' })
    await expect(
      make(new GitButlerInstallError('gitbutler_install_cancelled', 'stop')).install(context())
    ).rejects.toMatchObject({ code: 'cancelled' })
    await expect(make(new Error('ENOENT')).install(context())).rejects.toMatchObject({
      code: 'install_failed',
    })
  })
})

describe('GitButler provider', () => {
  const state = (change: Partial<GitButlerState>): GitButlerState => ({
    gitbutler: { state: 'missing' },
    testedVersion: '0.23.2',
    downloadMb: 47,
    installSource: 'installer',
    install: { state: 'idle' },
    worktrees: true,
    worktreesLocked: false,
    consent: 'pending',
    sessionBranches: [],
    ...change,
  })

  test('maps the GitButler host onto prerequisite states', () => {
    expect(gitButlerProbe(state({}), mac)).toMatchObject({
      state: 'missing',
      install: { available: true, source: 'gitbutler-installer' },
    })
    expect(gitButlerProbe(state({ installSource: 'flathub' }), linux()).install.source).toBe(
      'flathub'
    )
    expect(
      gitButlerProbe(
        state({ gitbutler: { state: 'unavailable', reason: 'unsupported_platform' } }),
        windows()
      ).state
    ).toBe('unsupported')
    expect(
      gitButlerProbe(
        state({
          gitbutler: {
            state: 'installed',
            version: '0.20.0',
            path: '/x/but',
            channel: 'app',
            supported: false,
          },
        }),
        mac
      )
    ).toMatchObject({ state: 'missing', reason: 'outdated', version: '0.20.0' })
    expect(
      gitButlerProbe(
        state({
          gitbutler: {
            state: 'installed',
            version: '0.23.2',
            path: '/x/but',
            channel: 'app',
            supported: true,
          },
        }),
        mac
      )
    ).toEqual({ state: 'ready', version: '0.23.2', install: { available: false } })
  })

  function fakeHost(sequence: GitButlerState['install'][]) {
    let cancelled = 0
    const host = {
      install: async () => state({ install: sequence.shift() ?? { state: 'idle' } }),
      status: async () => state({ install: sequence.shift() ?? { state: 'idle' } }),
      cancelInstall: async () => {
        cancelled += 1
        return state({})
      },
    } as unknown as GitButlerHost
    return { host, cancelled: () => cancelled }
  }

  test("follows GitButler's installer and forwards its progress", async () => {
    const { host } = fakeHost([
      { state: 'installing', phase: 'resolving', percent: 0 },
      { state: 'installing', phase: 'downloading', percent: 40 },
      { state: 'idle' },
    ])
    const provider = createGitButlerProvider({ host, facts: mac, sleep: async () => {} })
    const ctx = context()
    expect(await provider.install(ctx)).toBe('installed')
    expect(ctx.seen).toEqual(['preparing', 'preparing', 'downloading'])
  })

  test("GitButler's failure is a failed install with its message", async () => {
    const { host } = fakeHost([
      { state: 'installing', phase: 'resolving', percent: 0 },
      { state: 'failed', message: 'flatpak missing' },
    ])
    const provider = createGitButlerProvider({ host, facts: linux(), sleep: async () => {} })
    await expect(provider.install(context())).rejects.toMatchObject({
      code: 'install_failed',
      message: 'flatpak missing',
    })
  })

  test("cancel reaches GitButler's installer", async () => {
    const abort = new AbortController()
    const { host, cancelled } = fakeHost([
      { state: 'installing', phase: 'resolving', percent: 0 },
      { state: 'installing', phase: 'downloading', percent: 10 },
      { state: 'idle' },
    ])
    const provider = createGitButlerProvider({
      host,
      facts: mac,
      sleep: async () => abort.abort(),
    })
    await expect(provider.install(context(abort.signal))).rejects.toMatchObject({
      code: 'cancelled',
    })
    expect(cancelled()).toBe(1)
  })

  test('a cancel while the installer is still starting reaches it too', async () => {
    const abort = new AbortController()
    const { host, cancelled } = fakeHost([
      { state: 'installing', phase: 'resolving', percent: 0 },
      { state: 'installing', phase: 'downloading', percent: 10 },
      { state: 'idle' },
    ])
    const provider = createGitButlerProvider({
      host: {
        ...host,
        install: () => {
          abort.abort()
          return host.install()
        },
      },
      facts: mac,
      sleep: async () => {},
    })
    await expect(provider.install(context(abort.signal))).rejects.toMatchObject({
      code: 'cancelled',
    })
    expect(cancelled()).toBe(1)
  })
})

/** A provider whose probe and install the test drives step by step. */
function scripted(id: PrerequisiteId, initial: ProbeResult) {
  let probeResult = initial
  let probes = 0
  let installs = 0
  let release: ((value: InstallResult | Error) => void) | undefined
  let lastContext: InstallContext | undefined
  const provider: PrerequisiteProvider = {
    id,
    minimumVersion: '1.0.0',
    probe: async () => {
      probes += 1
      return probeResult
    },
    install: (ctx) => {
      installs += 1
      lastContext = ctx
      return new Promise<InstallResult>((resolve, reject) => {
        release = (value) => (value instanceof Error ? reject(value) : resolve(value))
        ctx.signal.addEventListener('abort', () =>
          reject(new PrerequisiteInstallError('cancelled', 'cancelled'))
        )
      })
    },
  }
  return {
    provider,
    set: (next: ProbeResult) => {
      probeResult = next
    },
    finish: (value: InstallResult | Error) => release?.(value),
    progress: (percent: number, line: string) =>
      lastContext?.progress({ phase: 'downloading', percent, line }),
    probes: () => probes,
    installs: () => installs,
  }
}

const missing: ProbeResult = {
  state: 'missing',
  reason: 'not_installed',
  install: { available: true, source: 'winget' },
}
const ready: ProbeResult = { state: 'ready', version: '2.0.0', install: { available: false } }

function service(...providers: PrerequisiteProvider[]) {
  let clock = Date.parse('2026-12-06T12:00:00.000Z')
  const deferrals = memoryDeferrals()
  const svc = createPrerequisiteService({
    facts: mac,
    providers,
    deferrals,
    now: () => clock,
    probeTtlMs: 1_000,
  })
  return { svc, deferrals, tick: (ms: number) => (clock += ms) }
}

const item = (report: { prerequisites: readonly { id: string }[] }, id: PrerequisiteId) =>
  report.prerequisites.find((entry) => entry.id === id) as never as {
    state: string
    reason?: string
    message?: string
    job: { state: string; percent?: number; line?: string }
    deferred: boolean
    lastOutcome?: { result: string; message?: string }
    version?: string
  }
const mode = (report: { modes: readonly { mode: string; readiness: string }[] }, name: string) =>
  report.modes.find((entry) => entry.mode === name)!.readiness

describe('prerequisite service', () => {
  test('reports every prerequisite and mode, decodable on the wire', async () => {
    const git = scripted('git', ready)
    const sbx = scripted('docker-sandboxes', missing)
    const { svc } = service(git.provider, sbx.provider)
    const report = decodeHostPrerequisiteReport(await svc.status())
    expect(report.host).toEqual({ platform: 'darwin', arch: 'arm64', osVersion: 'macOS 15' })
    expect(item(report, 'git')).toMatchObject({ state: 'ready', version: '2.0.0' })
    expect(mode(report, 'local')).toBe('ready')
    expect(mode(report, 'worktree')).toBe('ready')
    expect(mode(report, 'sandbox')).toBe('needs_setup')
  })

  test('probes are cached until Recheck or the TTL', async () => {
    const git = scripted('git', missing)
    const { svc, tick } = service(git.provider)
    await svc.status()
    await svc.status()
    expect(git.probes()).toBe(1)
    await svc.status({ refresh: true })
    expect(git.probes()).toBe(2)
    tick(2_000)
    await svc.status()
    expect(git.probes()).toBe(3)
  })

  test('install runs, reports progress, and ends ready only when detection says so', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    let report = await svc.install('git')
    expect(item(report, 'git').job.state).toBe('running')
    expect(mode(report, 'worktree')).toBe('installing')
    git.progress(42, 'Downloading Git')
    report = await svc.status()
    expect(item(report, 'git').job).toMatchObject({ percent: 42, line: 'Downloading Git' })
    git.set(ready)
    git.finish('installed')
    await svc.settled()
    report = await svc.status()
    expect(item(report, 'git')).toMatchObject({
      state: 'ready',
      job: { state: 'idle' },
      lastOutcome: { result: 'succeeded' },
    })
    expect(mode(report, 'worktree')).toBe('ready')
  })

  test('an installer that succeeds but leaves nothing to find is failed, never ready', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    git.finish('installed')
    await svc.settled()
    const report = await svc.status()
    expect(item(report, 'git')).toMatchObject({ state: 'failed', reason: 'install_failed' })
    expect(mode(report, 'worktree')).toBe('failed')
  })

  test('a failed install can be retried', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    git.finish(new PrerequisiteInstallError('install_failed', 'winget exited 5'))
    await svc.settled()
    expect(item(await svc.status(), 'git')).toMatchObject({
      state: 'failed',
      message: 'winget exited 5',
    })
    await svc.install('git')
    expect(git.installs()).toBe(2)
    git.set(ready)
    git.finish('installed')
    await svc.settled()
    expect(item(await svc.status(), 'git').state).toBe('ready')
  })

  test('a timed-out install says so', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    git.finish(new PrerequisiteInstallError('install_timeout', 'took too long'))
    await svc.settled()
    expect(item(await svc.status(), 'git').reason).toBe('install_timeout')
  })

  test('cancel stops the job and leaves the prerequisite missing', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    await svc.cancel('git')
    await svc.settled()
    const report = await svc.status()
    expect(item(report, 'git')).toMatchObject({
      state: 'missing',
      job: { state: 'idle' },
      lastOutcome: { result: 'cancelled' },
    })
    expect(mode(report, 'worktree')).toBe('needs_setup')
  })

  test('an install handed to an OS dialog asks the person to finish it', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    git.finish('handed_off')
    await svc.settled()
    expect(item(await svc.status(), 'git')).toMatchObject({
      state: 'action_required',
      reason: 'finish_install',
    })
    git.set(ready)
    expect(item(await svc.status({ refresh: true }), 'git').state).toBe('ready')
  })

  test('jobs run in parallel and one failing never stops another', async () => {
    const git = scripted('git', missing)
    const sbx = scripted('docker-sandboxes', missing)
    const { svc } = service(git.provider, sbx.provider)
    await svc.install('git')
    const both = await svc.install('docker-sandboxes')
    expect(item(both, 'git').job.state).toBe('running')
    expect(item(both, 'docker-sandboxes').job.state).toBe('running')
    sbx.finish(new PrerequisiteInstallError('install_failed', 'brew failed'))
    git.set(ready)
    git.finish('installed')
    await svc.settled()
    const report = await svc.status()
    expect(mode(report, 'worktree')).toBe('ready')
    expect(mode(report, 'sandbox')).toBe('failed')
  })

  test('install twice while running starts one job; ready installs nothing', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await svc.install('git')
    await svc.install('git')
    expect(git.installs()).toBe(1)
    git.set(ready)
    git.finish('installed')
    await svc.settled()
    await svc.install('git')
    expect(git.installs()).toBe(1)
  })

  test('two installs asked for at once start one job', async () => {
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    await Promise.all([svc.install('git'), svc.install('git')])
    expect(git.installs()).toBe(1)
    await svc.cancel('git')
    await svc.settled()
    expect(item(await svc.status(), 'git').job.state).toBe('idle')
  })

  test('refuses an install ADEA cannot run, with the reason', async () => {
    const sbx = scripted('docker-sandboxes', {
      state: 'unsupported',
      reason: 'os_version',
      message: 'Docker Sandboxes needs macOS 14 or later.',
      install: { available: false },
    })
    const manual = scripted('git', {
      state: 'missing',
      reason: 'not_installed',
      install: { available: false, command: 'sudo apt install git' },
    })
    const { svc } = service(sbx.provider, manual.provider)
    await expect(svc.install('docker-sandboxes')).rejects.toMatchObject({
      code: 'capability_unavailable',
      message: 'Docker Sandboxes needs macOS 14 or later.',
    })
    await expect(svc.install('git')).rejects.toBeInstanceOf(PrerequisiteServiceError)
    expect(sbx.installs() + manual.installs()).toBe(0)
    expect(mode(await svc.status(), 'sandbox')).toBe('unsupported')
  })

  test('Not now is remembered, never makes a mode ready, and an install clears it', async () => {
    const sbx = scripted('docker-sandboxes', missing)
    const { svc, deferrals } = service(sbx.provider)
    let report = await svc.defer('docker-sandboxes', true)
    expect(item(report, 'docker-sandboxes').deferred).toBe(true)
    expect(mode(report, 'sandbox')).toBe('deferred')
    expect([...deferrals.value]).toEqual(['docker-sandboxes'])
    report = await svc.install('docker-sandboxes')
    expect(item(report, 'docker-sandboxes').deferred).toBe(false)
    sbx.finish(new PrerequisiteInstallError('cancelled', 'x'))
    await svc.settled()
  })

  // #344/#348 Q17: installed outside ADEA after Not now, Check again reads Ready and the
  // deferral leaves prerequisites.json with it.
  test('Not now is dropped from the store once the prerequisite reads ready', async () => {
    const sbx = scripted('docker-sandboxes', missing)
    const { svc, deferrals } = service(sbx.provider)
    await svc.defer('docker-sandboxes', true)
    expect([...deferrals.value]).toEqual(['docker-sandboxes'])
    sbx.set(ready)
    const report = await svc.status({ refresh: true })
    expect(item(report, 'docker-sandboxes')).toMatchObject({ state: 'ready', deferred: false })
    expect([...deferrals.value]).toEqual([])
  })

  test('a probe that throws is failed, not ready', async () => {
    const broken: PrerequisiteProvider = {
      id: 'git',
      probe: async () => {
        throw new Error('boom')
      },
      install: async () => 'installed',
    }
    const { svc } = service(broken)
    const report = await svc.status()
    expect(item(report, 'git')).toMatchObject({ state: 'failed', reason: 'probe_failed' })
    expect(mode(report, 'worktree')).toBe('failed')
  })

  test('an unknown prerequisite is not found', async () => {
    const { svc } = service(scripted('git', ready).provider)
    await expect(svc.install('gitbutler')).rejects.toMatchObject({ code: 'not_found' })
  })

  test('the file store is not written over while it cannot be read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-prerequisites-'))
    try {
      const path = join(dir, 'desktop-state', 'prerequisites.json')
      const store = fileDeferralStore(dir)
      store.write(new Set(['gitbutler', 'docker-sandboxes']))
      await whileUnreadable(path, () => {
        const deferred = new Set(store.read()).add('git')
        expect(() => store.write(deferred)).toThrow('EIO')
      })
      expect(store.read().size).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the file store keeps deferrals across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'adea-prerequisites-'))
    try {
      const store = fileDeferralStore(dir)
      expect([...store.read()]).toEqual([])
      store.write(new Set(['gitbutler', 'docker-sandboxes']))
      expect([...fileDeferralStore(dir).read()].toSorted()).toEqual([
        'docker-sandboxes',
        'gitbutler',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('dev.prerequisites.* registration', () => {
  test('decodes bodies, requires approval, and maps service errors', async () => {
    const providers = new Map<string, (command: { body: unknown }) => Promise<unknown>>()
    const authority = {
      registerCommandProvider: (
        operation: string,
        handler: (command: { body: unknown }) => Promise<unknown>
      ) => providers.set(operation, handler),
    }
    const git = scripted('git', missing)
    const { svc } = service(git.provider)
    const operations = registerPrerequisitesRuntime({ authority: authority as never, service: svc })
    expect([...operations].toSorted()).toEqual([
      'dev.prerequisites.cancel',
      'dev.prerequisites.defer',
      'dev.prerequisites.install',
      'dev.prerequisites.status',
    ])
    const call = (operation: string, body: unknown) => providers.get(operation)!({ body })
    await expect(call('dev.prerequisites.install', { prerequisiteId: 'git' })).rejects.toThrow()
    await expect(
      call('dev.prerequisites.install', { prerequisiteId: 'git', approved: false })
    ).rejects.toThrow()
    expect(git.installs()).toBe(0)
    await call('dev.prerequisites.install', { prerequisiteId: 'git', approved: true })
    expect(git.installs()).toBe(1)
    await call('dev.prerequisites.cancel', { prerequisiteId: 'git' })
    await svc.settled()
    await call('dev.prerequisites.defer', { prerequisiteId: 'git', deferred: true })
    const report = (await call('dev.prerequisites.status', { refresh: true })) as never
    expect(item(report, 'git').deferred).toBe(true)
    await expect(
      call('dev.prerequisites.install', { prerequisiteId: 'gitbutler', approved: true })
    ).rejects.toMatchObject({ code: 'not_found', retryable: false })
  })
})
