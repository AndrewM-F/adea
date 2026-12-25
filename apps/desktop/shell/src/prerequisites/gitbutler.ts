// GitButler as an optional prerequisite of Local mode, over the existing GitButler host
// (../gitbutler/host.ts): its detection, its consent-gated official installer (macOS) or Flathub
// app (Linux), and its cancel. Nothing here changes GitButler's own preferences (consent, metrics,
// the Worktrees switch); those stay in Settings › Source control.
import type {
  GitButlerInstallPhase,
  GitButlerState,
} from '../../../../../packages/types/src/dev-runtime-gitbutler'
import type {
  PrerequisiteInstall,
  PrerequisiteJobPhase,
} from '../../../../../packages/types/src/dev-runtime-prerequisites'
import type { GitButlerHost } from '../gitbutler/host'
import gitButlerCompat from '../gitbutler/compat.json'
import compat from './compat.json'
import type { HostFacts } from './host'
import { PrerequisiteInstallError, type PrerequisiteProvider, type ProbeResult } from './provider'

const POLL_MS = 500
const docsUrl = compat.gitbutler.docsUrl

const PHASES: Readonly<Record<GitButlerInstallPhase, PrerequisiteJobPhase>> = {
  resolving: 'preparing',
  downloading: 'downloading',
  verifying: 'verifying',
  installing: 'installing',
  done: 'installing',
}

export function gitButlerProbe(state: GitButlerState, facts: HostFacts): ProbeResult {
  const installer: PrerequisiteInstall =
    (facts.platform === 'darwin' || facts.platform === 'linux') &&
    (facts.arch === 'arm64' || facts.arch === 'x64')
      ? {
          available: true,
          source: state.installSource === 'flathub' ? 'flathub' : 'gitbutler-installer',
          docsUrl,
        }
      : { available: false, source: 'manual', docsUrl }
  const found = state.gitbutler
  if (found.state === 'unavailable')
    return {
      state: 'unsupported',
      reason: 'platform',
      message: 'GitButler is not available on Windows.',
      install: { available: false, docsUrl },
    }
  if (found.state === 'missing')
    return { state: 'missing', reason: 'not_installed', install: installer }
  if (!found.supported)
    return {
      state: 'missing',
      reason: 'outdated',
      message: `GitButler ${gitButlerCompat.minimum} or later is needed.`,
      version: found.version,
      install: installer,
    }
  return { state: 'ready', version: found.version, install: { available: false } }
}

export function createGitButlerProvider(
  input: Readonly<{
    host: GitButlerHost
    facts: HostFacts
    sleep?: (ms: number) => Promise<void>
  }>
): PrerequisiteProvider {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  return {
    id: 'gitbutler',
    minimumVersion: gitButlerCompat.minimum,
    async probe(refresh) {
      return gitButlerProbe(await input.host.status({ refresh }), input.facts)
    },
    async install(context) {
      context.progress({ phase: 'preparing' })
      let state = await input.host.install()
      const onAbort = () => void input.host.cancelInstall().catch(() => undefined)
      context.signal.addEventListener('abort', onAbort, { once: true })
      try {
        // Cancelled while the installer was starting: nobody was listening yet.
        if (context.signal.aborted) {
          onAbort()
          state = await input.host.status()
        }
        while (state.install.state === 'installing') {
          context.progress({
            phase: PHASES[state.install.phase],
            percent: state.install.percent,
            ...(state.install.line ? { line: state.install.line } : {}),
          })
          await sleep(POLL_MS)
          state = await input.host.status()
        }
      } finally {
        context.signal.removeEventListener('abort', onAbort)
      }
      if (context.signal.aborted)
        throw new PrerequisiteInstallError('cancelled', 'install cancelled')
      if (state.install.state === 'failed')
        throw new PrerequisiteInstallError('install_failed', state.install.message)
      return 'installed'
    },
  }
}
