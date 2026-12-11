// Git on the execution machine. Worktree mode needs it; Local and Sandbox are better with it.
// - macOS: Apple's Command Line Tools (`xcode-select --install` opens Apple's own installer, which
//   the person finishes). `/usr/bin/git` is only a shim until they are installed, and running it
//   would open that dialog, so it is never run before `xcode-select -p` says the tools are there.
// - Windows: `winget install Git.Git` (Git for Windows' official package).
// - Linux: the distribution's package manager needs root, so ADEA shows the command and never runs
//   it.
import type { PrerequisiteInstall } from '../../../../../packages/types/src/dev-runtime-prerequisites'
import { compareVersions } from '../dev-runtime/discovery/probe'
import { gitChildEnv, resolveGitExecutable } from '../dev-runtime/worktrees/git-run'
import type { RunProcess } from '../gitbutler/install'
import compat from './compat.json'
import { findExecutable, toolEnv, type FileProbe, type HostFacts } from './host'
import {
  PrerequisiteInstallError,
  lastLines,
  runInstallStep,
  runProbe,
  versionIn,
  type PrerequisiteProvider,
  type ProbeResult,
} from './provider'

const INSTALL_TIMEOUT_MS = 15 * 60_000

/** The package-manager command for this distribution, or undefined when it is not known. */
export function linuxGitCommand(facts: HostFacts): string | undefined {
  const family = [facts.linux?.id, ...(facts.linux?.idLike ?? [])]
  if (family.some((id) => id === 'debian' || id === 'ubuntu')) return 'sudo apt install git'
  if (family.some((id) => id === 'fedora' || id === 'rhel' || id === 'centos'))
    return 'sudo dnf install git'
  if (family.some((id) => id === 'arch')) return 'sudo pacman -S git'
  if (family.some((id) => id === 'suse' || id === 'opensuse')) return 'sudo zypper install git'
  return undefined
}

/** winget lives in the per-user WindowsApps folder, which a GUI launch may not have on PATH. */
export function wingetPath(facts: HostFacts, files: FileProbe): string | undefined {
  const local = facts.env.LOCALAPPDATA
  return findExecutable(facts, ['winget'], files, local ? [`${local}\\Microsoft\\WindowsApps`] : [])
}

export const wingetArgs = (verb: 'install' | 'upgrade', id: string): string[] => [
  verb,
  '--id',
  id,
  '--exact',
  '--source',
  'winget',
  '--silent',
  '--disable-interactivity',
  '--accept-package-agreements',
  '--accept-source-agreements',
]

export function createGitProvider(
  input: Readonly<{ facts: HostFacts; run: RunProcess; files: FileProbe }>
): PrerequisiteProvider {
  const { facts, run, files } = input
  const env = () => toolEnv(facts)
  const docsUrl = compat.git.docsUrl

  function installPlan(outdated: boolean): PrerequisiteInstall {
    if (facts.platform === 'darwin')
      return outdated
        ? { available: false, source: 'manual', docsUrl }
        : { available: true, source: 'xcode-clt', docsUrl }
    if (facts.platform === 'win32')
      return wingetPath(facts, files)
        ? { available: true, source: 'winget', docsUrl }
        : { available: false, source: 'manual', docsUrl }
    const command = facts.platform === 'linux' ? linuxGitCommand(facts) : undefined
    return { available: false, source: 'manual', ...(command ? { command } : {}), docsUrl }
  }

  const missing = (): ProbeResult => ({
    state: 'missing',
    reason: 'not_installed',
    install: installPlan(false),
  })

  async function commandLineToolsInstalled(): Promise<boolean> {
    const answer = await runProbe(
      run,
      '/usr/bin/xcode-select',
      ['-p'],
      env(),
      compat.probeTimeoutMs
    )
    return answer?.exitCode === 0
  }

  async function locate(): Promise<string | undefined> {
    // The same search the git runner makes (#336 Q29): a git found anywhere else read Ready while
    // every git child failed to spawn.
    if (facts.platform !== 'darwin')
      return (
        resolveGitExecutable(facts.env, facts.platform, files.executable ?? files.exists) ??
        undefined
      )
    // A Homebrew or other Git wins over Apple's shim; the shim counts only with the tools behind it.
    const other = findExecutable(facts, ['git'], files, [], ['/usr/bin'])
    if (other) return other
    if (!(files.executable ?? files.exists)('/usr/bin/git')) return undefined
    return (await commandLineToolsInstalled()) ? '/usr/bin/git' : undefined
  }

  async function probe(): Promise<ProbeResult> {
    const path = await locate()
    if (!path) return missing()
    // And with the runner's environment, so Ready means a git child can run.
    const answer = await runProbe(
      run,
      path,
      ['--version'],
      gitChildEnv(facts.env, facts.platform),
      compat.probeTimeoutMs
    )
    const version = answer?.exitCode === 0 ? versionIn(answer.output) : undefined
    if (!version)
      return {
        state: 'failed',
        reason: 'probe_failed',
        message: 'Git is installed but did not answer.',
        install: installPlan(false),
      }
    if (compareVersions(version, compat.git.minimum) < 0)
      return {
        state: 'missing',
        reason: 'outdated',
        message: `Git ${compat.git.minimum} or later is needed.`,
        version,
        install: installPlan(true),
      }
    return { state: 'ready', version, install: { available: false } }
  }

  return {
    id: 'git',
    minimumVersion: compat.git.minimum,
    probe,
    async install(context) {
      context.progress({ phase: 'preparing' })
      if (facts.platform === 'darwin') {
        // Opens Apple's installer and returns; exit 1 means the tools are already being installed
        // or are installed, which the recheck tells apart.
        await runInstallStep(run, '/usr/bin/xcode-select', ['--install'], {
          env: env(),
          timeoutMs: compat.probeTimeoutMs,
          context,
          name: 'Command Line Tools',
        })
        return 'handed_off'
      }
      const winget = facts.platform === 'win32' ? wingetPath(facts, files) : undefined
      if (!winget)
        throw new PrerequisiteInstallError('install_failed', 'ADEA cannot install Git here')
      const current = await probe()
      const verb = current.reason === 'outdated' ? 'upgrade' : 'install'
      context.progress({ phase: 'installing' })
      const result = await runInstallStep(run, winget, wingetArgs(verb, compat.git.wingetId), {
        env: env(),
        timeoutMs: INSTALL_TIMEOUT_MS,
        context,
        name: 'Git',
      })
      if (result.exitCode !== 0)
        throw new PrerequisiteInstallError(
          'install_failed',
          `winget could not install Git (exit ${result.exitCode}): ${lastLines(result.output)}`
        )
      return 'installed'
    },
  }
}
