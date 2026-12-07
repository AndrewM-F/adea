// Docker Sandboxes (`sbx`) on the execution machine, for Sandbox mode. Docker's support matrix
// (docs.docker.com/ai/sandboxes/install):
// - macOS 14 (Sonoma) or later on Apple silicon: `brew trust docker/tap`, then
//   `brew install docker/tap/sbx`, through the person's own Homebrew.
// - Windows 11 on 64-bit Intel/AMD: `winget install Docker.sbx` (current user, no admin). Local
//   sandboxes need the Windows Hypervisor Platform feature, turned on from an elevated PowerShell.
// - Ubuntu 24.04 or later on x86_64/arm64: Docker's apt repository and `apt install docker-sbx`,
//   which need root, so ADEA shows the command and never runs it. Local sandboxes need KVM and the
//   user in the `kvm` group.
// - Other Linux distributions: Docker publishes no package, but its own binary runs wherever KVM
//   works (Arch's AUR `docker-sbx` repackages it). Such a machine is never called unsupported: an
//   installed `sbx` is checked like anywhere else, and a missing one is missing, with the AUR
//   command on Arch and Docker's install page elsewhere.
// Docker Desktop and Docker Engine are not needed. `sbx` has no sign-in status command, so
// readiness is `sbx ls --json --no-input`: it answers once the person signed in with `sbx login`.
import type { PrerequisiteInstall } from '../../../../../packages/types/src/dev-runtime-prerequisites'
import { compareVersions } from '../dev-runtime/discovery/probe'
import {
  KEYRING_LOCKED_MESSAGE,
  SBX_KEYRING_LOCKED,
  sbxChildEnv,
} from '../dev-runtime/execution/sandbox/sbx'
import type { RunProcess } from '../gitbutler/install'
import compat from './compat.json'
import { wingetArgs, wingetPath } from './git'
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

const SBX = compat.dockerSandboxes
const docsUrl = SBX.docsUrl

type Support =
  | Readonly<{ supported: true }>
  | Readonly<{
      supported: false
      reason: 'platform' | 'os_version' | 'architecture' | 'virtualization'
      message: string
    }>

/** Whether Docker supports local sandboxes on this OS, version and CPU. */
export function sandboxSupport(facts: HostFacts, files: FileProbe): Support {
  if (facts.platform === 'darwin') {
    if (facts.arch !== 'arm64')
      return {
        supported: false,
        reason: 'architecture',
        message: 'Docker Sandboxes needs a Mac with Apple silicon.',
      }
    if ((facts.macosMajor ?? 0) < SBX.macosMinimumMajor)
      return {
        supported: false,
        reason: 'os_version',
        message: `Docker Sandboxes needs macOS ${SBX.macosMinimumMajor} or later.`,
      }
    return { supported: true }
  }
  if (facts.platform === 'win32') {
    if (facts.arch !== 'x64')
      return {
        supported: false,
        reason: 'architecture',
        message: 'Docker Sandboxes needs a 64-bit Intel or AMD PC.',
      }
    if ((facts.windowsBuild ?? 0) < SBX.windowsMinimumBuild)
      return {
        supported: false,
        reason: 'os_version',
        message: 'Docker Sandboxes needs Windows 11.',
      }
    return { supported: true }
  }
  if (facts.platform === 'linux') {
    if (facts.arch !== 'x64' && facts.arch !== 'arm64')
      return {
        supported: false,
        reason: 'architecture',
        message: 'Docker Sandboxes needs a 64-bit Intel, AMD or Arm machine.',
      }
    if (!files.exists('/dev/kvm'))
      return {
        supported: false,
        reason: 'virtualization',
        message:
          'Docker Sandboxes needs hardware virtualization (KVM). Turn it on in the firmware, or use nested virtualization in a VM.',
      }
    return { supported: true }
  }
  return {
    supported: false,
    reason: 'platform',
    message: 'Docker Sandboxes runs on macOS, Windows and Linux.',
  }
}

/** Ubuntu 24.04 or later, the only Linux Docker supports for Docker Sandboxes. */
function supportedUbuntu(facts: HostFacts): boolean {
  return (
    facts.linux?.id === 'ubuntu' &&
    facts.linux.versionId !== undefined &&
    compareVersions(facts.linux.versionId, SBX.ubuntuMinimumVersion) >= 0
  )
}

/** Arch Linux or a distribution built on it (omarchy, EndeavourOS, Manjaro). */
function archLinux(facts: HostFacts): boolean {
  return facts.linux?.id === 'arch' || facts.linux?.idLike.includes('arch') === true
}

/** Why `sbx ls` refused, from its output. */
export function classifySbxRefusal(
  output: string,
  platform: NodeJS.Platform
): Omit<ProbeResult, 'version' | 'install'> & { command?: string } {
  // Checked first: the keyring's own words ("login keyring") would read as a sign-in.
  if (SBX_KEYRING_LOCKED.test(output))
    return {
      state: 'action_required',
      reason: 'permission',
      message: KEYRING_LOCKED_MESSAGE,
    }
  if (/log ?in|sign(?:ed)? ?in|not (?:logged|signed)|unauthori[sz]ed|unauthenticated/i.test(output))
    return {
      state: 'action_required',
      reason: 'sign_in',
      message: 'Sign in to Docker on this machine.',
      command: 'sbx login',
    }
  if (/kvm|hypervisor|virtuali[sz]ation/i.test(output))
    return {
      state: 'action_required',
      reason: 'permission',
      message:
        platform === 'win32'
          ? 'Turn on the Windows Hypervisor Platform from an elevated PowerShell, then restart.'
          : 'Allow your user to use KVM, then sign out and back in.',
      command: platform === 'win32' ? SBX.windowsHypervisorCommand : SBX.kvmGroupCommand,
    }
  return {
    state: 'failed',
    reason: 'probe_failed',
    message: 'Docker Sandboxes did not answer. Run sbx diagnose on this machine.',
  }
}

export function createDockerSandboxesProvider(
  input: Readonly<{ facts: HostFacts; run: RunProcess; files: FileProbe }>
): PrerequisiteProvider {
  const { facts, run, files } = input
  const env = (extra: Readonly<Record<string, string>> = {}) => toolEnv(facts, extra)
  // `sbx` itself also reads its state dirs and sign-in store, and never gets the SSH agent.
  const sbxEnv = () => sbxChildEnv(facts)
  const brew = () => findExecutable(facts, ['brew'], files)

  /** Where `sbx` lands right after an install, before the app's PATH knows about it. */
  function extraDirs(): string[] {
    if (facts.platform === 'win32' && facts.env.LOCALAPPDATA)
      return [`${facts.env.LOCALAPPDATA}\\Microsoft\\WinGet\\Links`]
    return []
  }

  function installPlan(): PrerequisiteInstall {
    if (facts.platform === 'darwin')
      return brew()
        ? { available: true, source: 'homebrew', docsUrl }
        : {
            available: false,
            source: 'manual',
            command: `brew install ${SBX.homebrewFormula}`,
            docsUrl,
          }
    if (facts.platform === 'win32')
      return wingetPath(facts, files)
        ? { available: true, source: 'winget', docsUrl }
        : { available: false, source: 'manual', docsUrl }
    if (supportedUbuntu(facts))
      return { available: false, source: 'manual', command: SBX.linuxInstallCommand, docsUrl }
    if (archLinux(facts))
      return {
        available: false,
        source: 'manual',
        command: SBX.archInstallCommand,
        docsUrl: SBX.archDocsUrl,
      }
    return { available: false, source: 'manual', docsUrl }
  }

  async function probe(): Promise<ProbeResult> {
    const support = sandboxSupport(facts, files)
    if (!support.supported)
      return {
        state: 'unsupported',
        reason: support.reason,
        message: support.message,
        install: { available: false, docsUrl },
      }
    const sbx = findExecutable(facts, ['sbx'], files, extraDirs())
    if (!sbx) return { state: 'missing', reason: 'not_installed', install: installPlan() }
    const answer = await runProbe(run, sbx, ['version'], sbxEnv(), compat.probeTimeoutMs)
    const version = answer?.exitCode === 0 ? versionIn(answer.output) : undefined
    if (!version)
      return {
        state: 'failed',
        reason: 'probe_failed',
        message: 'Docker Sandboxes is installed but did not answer.',
        install: installPlan(),
      }
    if (compareVersions(version, SBX.minimum) < 0)
      return {
        state: 'missing',
        reason: 'outdated',
        message: `Docker Sandboxes ${SBX.minimum} or later is needed.`,
        version,
        install: installPlan(),
      }
    if (facts.platform === 'linux' && !files.readWrite('/dev/kvm'))
      return {
        state: 'action_required',
        reason: 'permission',
        message: 'Allow your user to use KVM, then sign out and back in.',
        version,
        install: { available: false, source: 'manual', command: SBX.kvmGroupCommand, docsUrl },
      }
    const ready = await runProbe(
      run,
      sbx,
      ['ls', '--json', '--no-input'],
      sbxEnv(),
      compat.probeTimeoutMs
    )
    if (ready?.exitCode === 0) return { state: 'ready', version, install: { available: false } }
    const { command, ...refusal } = classifySbxRefusal(ready?.output ?? '', facts.platform)
    return {
      ...refusal,
      version,
      install: {
        available: false,
        ...(command ? { source: 'manual' as const, command } : {}),
        docsUrl,
      },
    }
  }

  return {
    id: 'docker-sandboxes',
    minimumVersion: SBX.minimum,
    probe,
    async install(context) {
      context.progress({ phase: 'preparing' })
      const current = await probe()
      const upgrade = current.reason === 'outdated'
      if (facts.platform === 'darwin') {
        const brewPath = brew()
        if (!brewPath)
          throw new PrerequisiteInstallError('install_failed', 'Homebrew was not found')
        // Homebrew's analytics stay off for anything ADEA runs.
        const brewEnv = env({
          HOMEBREW_NO_ANALYTICS: '1',
          HOMEBREW_NO_ENV_HINTS: '1',
          NONINTERACTIVE: '1',
        })
        context.progress({ phase: 'verifying' })
        const trust = await runInstallStep(run, brewPath, ['trust', SBX.homebrewTap], {
          env: brewEnv,
          timeoutMs: compat.probeTimeoutMs * 4,
          context,
          name: 'Docker Sandboxes',
        })
        // A Homebrew from before tap trust has no `trust` command and installs the tap as is.
        if (trust.exitCode !== 0 && !/unknown command/i.test(trust.output))
          throw new PrerequisiteInstallError(
            'install_failed',
            `Homebrew could not trust ${SBX.homebrewTap} (exit ${trust.exitCode}): ${lastLines(trust.output)}`
          )
        context.progress({ phase: 'installing' })
        const result = await runInstallStep(
          run,
          brewPath,
          [upgrade ? 'upgrade' : 'install', SBX.homebrewFormula],
          { env: brewEnv, timeoutMs: SBX.installTimeoutMs, context, name: 'Docker Sandboxes' }
        )
        if (result.exitCode !== 0)
          throw new PrerequisiteInstallError(
            'install_failed',
            `Homebrew could not install Docker Sandboxes (exit ${result.exitCode}): ${lastLines(result.output)}`
          )
        return 'installed'
      }
      const winget = facts.platform === 'win32' ? wingetPath(facts, files) : undefined
      if (!winget)
        throw new PrerequisiteInstallError(
          'install_failed',
          'ADEA cannot install Docker Sandboxes here'
        )
      context.progress({ phase: 'installing' })
      const result = await runInstallStep(
        run,
        winget,
        wingetArgs(upgrade ? 'upgrade' : 'install', SBX.wingetId),
        { env: env(), timeoutMs: SBX.installTimeoutMs, context, name: 'Docker Sandboxes' }
      )
      if (result.exitCode !== 0)
        throw new PrerequisiteInstallError(
          'install_failed',
          `winget could not install Docker Sandboxes (exit ${result.exitCode}): ${lastLines(result.output)}`
        )
      return 'installed'
    },
  }
}
