// The GitButler host behind `dev.gitbutler.*`: what GitButler install the user has, the
// consent-gated install, the effective Worktrees switch, and the per-session branches.
//
// The Worktrees switch is the `worktrees` desktop preference ('auto' | 'on' | 'off'), written by
// Settings › Source control and read here (like the app icon). 'auto' is OFF when GitButler is
// installed and ON otherwise; Windows is always ON. With worktrees OFF and GitButler installed,
// Adea is in "GitButler mode": sessions share the main checkout on their own GitButler branches,
// and Adea's own commit and merge-back in that checkout are refused (gitWriteGuard). Worktrees
// stay available: a session can still choose one.
import { spawn } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  GitButlerConsent,
  GitButlerInstallation,
  GitButlerInstallProgress,
  GitButlerMetricsChoice,
  GitButlerState,
} from '../../../../../packages/types/src/dev-runtime-gitbutler'
import {
  isExecutionMode,
  legacyWorktreesFor,
  type ExecutionMode,
} from '../../../../../packages/types/src/execution-mode'
import { writeFileDurably } from '../durable-file'
import { readJsonStateForUpdate } from '../json-state-file'
import { createButCli, type ButCli } from './cli'
import compat from './compat.json'
import { detectGitButler, type GitButlerDetection } from './detect'
import {
  approxDownloadMb,
  createGitButlerInstaller,
  installRecordPath,
  installSourceFor,
  upgradeLegacyFlatpakLauncher,
  type GitButlerInstaller,
} from './install'
import {
  createSavedBranches,
  createSessionBranchCoordinator,
  type SessionBranchCoordinator,
} from './session-branches'
import {
  parseWorktreeLocation,
  type WorktreeLocationPreference,
} from '../dev-runtime/worktrees/location'

export type WorktreesPreference = 'auto' | 'on' | 'off'

export class GitButlerHostError extends Error {
  constructor(
    readonly code: 'invalid_state' | 'capability_unavailable' | 'unavailable',
    message: string
  ) {
    super(message)
    this.name = 'GitButlerHostError'
  }
}

/**
 * The effective switch. 'auto' turns worktrees off for a GitButler Adea can drive and keeps them
 * on otherwise. Windows has no GitButler integration, so 'auto' there stays on; 'off' (Local, the
 * shared base checkout) is honoured on Windows like everywhere (adea#325).
 */
export function effectiveWorktrees(
  preference: WorktreesPreference,
  installation: GitButlerInstallation,
  platform: NodeJS.Platform
): boolean {
  if (preference === 'on') return true
  if (preference === 'off') return false
  if (platform === 'win32') return true
  // An older `but` keeps worktrees on.
  return !(installation.state === 'installed' && installation.supported)
}

/**
 * The switch as this machine applies it. The machine's default execution mode (Settings ›
 * Machines › Execution, adea#325) is canonical once chosen: Local is OFF and Worktree is ON. Until
 * one is chosen the legacy `worktrees` value stands, so nothing changes for anyone who never opens
 * the new settings.
 */
export function readWorktreesPreference(dataDir: string): WorktreesPreference {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    ) as {
      worktrees?: unknown
      executionMode?: unknown
    }
    if (isExecutionMode(raw.executionMode)) {
      const legacy = legacyWorktreesFor(raw.executionMode)
      if (legacy) return legacy
    }
    return raw.worktrees === 'on' || raw.worktrees === 'off' ? raw.worktrees : 'auto'
  } catch {
    return 'auto'
  }
}

/** The machine's stored default execution mode, when one was chosen (adea#325). */
export function readExecutionModePreference(dataDir: string): ExecutionMode | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    ) as { executionMode?: unknown }
    return isExecutionMode(raw.executionMode) ? raw.executionMode : undefined
  } catch {
    return undefined
  }
}

/** Settings › Source control › "Copy into new worktrees"; on unless turned off. */
export function readWorktreeCopyEnv(dataDir: string): boolean {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    ) as {
      worktreeCopyEnv?: unknown
    }
    return raw.worktreeCopyEnv !== false
  } catch {
    return true
  }
}

/** Settings › Machines › Execution › Worktree location; unreadable means inside the project. */
export function readWorktreeLocation(dataDir: string): WorktreeLocationPreference {
  try {
    const raw = JSON.parse(
      readFileSync(join(dataDir, 'desktop-state', 'preferences.json'), 'utf8')
    ) as { worktreeLocation?: unknown; worktreeFolder?: unknown }
    return parseWorktreeLocation(raw)
  } catch {
    return { location: 'project', folder: '' }
  }
}

const toInstallation = (detection: GitButlerDetection): GitButlerInstallation =>
  detection.state === 'installed'
    ? {
        state: 'installed',
        version: detection.version,
        path: detection.path,
        channel: detection.channel,
        supported: detection.supported,
      }
    : detection

export type GitButlerHost = Readonly<{
  status(options?: Readonly<{ refresh?: boolean }>): Promise<GitButlerState>
  install(): Promise<GitButlerState>
  cancelInstall(): Promise<GitButlerState>
  setConsent(consent: 'skipped' | 'accepted'): Promise<GitButlerState>
  /**
   * Answers the metrics question once: 'off' runs `but config metrics disable` first and records
   * the answer only when it succeeded; 'kept' records it and changes nothing in GitButler.
   */
  setMetrics(choice: 'off' | 'kept'): Promise<GitButlerState>
  openApp(): Promise<GitButlerState>
  /** True when sessions should share the main checkout on GitButler branches. */
  gitButlerMode(): boolean
  /** Throws in GitButler mode: Adea never commits, checks out or merges back there. */
  gitWriteGuard(action: 'commit' | 'checkout' | 'merge', repoRoot?: string): void
  cli(): ButCli | undefined
  sessions: SessionBranchCoordinator
}>

export type GitButlerHostInput = Readonly<{
  dataDir: string
  platform?: NodeJS.Platform
  detect?: () => Promise<GitButlerDetection>
  installer?: GitButlerInstaller
  readPreference?: () => WorktreesPreference
  readExecutionMode?: () => ExecutionMode | undefined
  /** Opens GitButler.app (macOS `open -a`). */
  launchApp?: () => Promise<void>
  /** How long a detection result is reused. */
  detectTtlMs?: number
  now?: () => number
}>

type Persisted = { consent: GitButlerConsent; metrics: GitButlerMetricsChoice }

function persistedOf(raw: Record<string, unknown> | undefined): Persisted {
  return {
    consent: raw?.consent === 'skipped' || raw?.consent === 'accepted' ? raw.consent : 'pending',
    metrics: raw?.metrics === 'off' || raw?.metrics === 'kept' ? raw.metrics : 'pending',
  }
}

export function createGitButlerHost(input: GitButlerHostInput): GitButlerHost {
  const platform = input.platform ?? process.platform
  const root = join(input.dataDir, 'tools', 'gitbutler')
  const installSource = installSourceFor(platform)
  const statePath = join(input.dataDir, 'gitbutler', 'state.json')
  const now = input.now ?? Date.now
  const ttl = input.detectTtlMs ?? 15_000
  const detect =
    input.detect ??
    (() => detectGitButler({ platform, installRecordPath: installRecordPath(root) }))
  const readPreference = input.readPreference ?? (() => readWorktreesPreference(input.dataDir))
  const readExecutionMode =
    input.readExecutionMode ?? (() => readExecutionModePreference(input.dataDir))
  const installer =
    input.installer ??
    createGitButlerInstaller({
      root,
      platform,
      locate: async () => {
        const found = await detect()
        return found.state === 'installed' ? found.path : undefined
      },
    })
  const launchApp =
    input.launchApp ??
    (() =>
      new Promise<void>((resolve, reject) => {
        if (platform !== 'darwin') {
          reject(
            new GitButlerHostError(
              'capability_unavailable',
              'Open GitButler from your applications'
            )
          )
          return
        }
        const child = spawn('/usr/bin/open', ['-a', 'GitButler'], { stdio: 'ignore' })
        child.on('error', reject)
        child.on('close', (code) =>
          code === 0
            ? resolve()
            : reject(new GitButlerHostError('unavailable', 'GitButler.app did not open'))
        )
      }))

  let detection: GitButlerDetection | undefined =
    platform === 'win32' ? { state: 'unavailable', reason: 'unsupported_platform' } : undefined
  let detectedAt = 0
  let detecting: Promise<GitButlerDetection> | undefined
  let progress: GitButlerInstallProgress = { state: 'idle' }
  let abort: AbortController | undefined
  /** Settles once the running install has ended and `progress` says how. */
  let running: Promise<void> | undefined
  let cli: ButCli | undefined

  function readPersisted(): Persisted {
    try {
      return persistedOf(JSON.parse(readFileSync(statePath, 'utf8')))
    } catch {
      return { consent: 'pending', metrics: 'pending' }
    }
  }
  function writePersisted(change: Partial<Persisted>) {
    const { consent, metrics } = {
      ...persistedOf(readJsonStateForUpdate(statePath)),
      ...change,
    }
    // An unanswered metrics question is not written, so the file stays as older hosts wrote it.
    const value = metrics === 'pending' ? { consent } : { consent, metrics }
    writeFileDurably(statePath, `${JSON.stringify(value)}\n`)
  }

  async function refreshDetection(force: boolean): Promise<GitButlerDetection> {
    if (platform === 'win32') return detection!
    if (!force && detection && now() - detectedAt < ttl) return detection
    if (platform === 'linux') upgradeLegacyFlatpakLauncher(root)
    detecting ??= detect()
      .then((found) => {
        detection = found
        detectedAt = now()
        // An earlier failure says nothing once GitButler is here, however it got here.
        if (found.state === 'installed' && found.supported && progress.state === 'failed')
          progress = { state: 'idle' }
        cli =
          found.state === 'installed' && found.supported
            ? createButCli({ binary: found.path })
            : undefined
        return found
      })
      .finally(() => {
        detecting = undefined
      })
    return detecting
  }

  const sessions = createSessionBranchCoordinator({
    cli: () => cli,
    saved: createSavedBranches(join(input.dataDir, 'gitbutler', 'sessions.json')),
  })
  // Detect once up front so GitButler mode is known before the first session starts.
  if (platform !== 'win32') void refreshDetection(false).catch(() => undefined)

  function snapshot(): GitButlerState {
    const installation = toInstallation(detection ?? { state: 'missing' })
    const persisted = readPersisted()
    const executionMode = readExecutionMode()
    return {
      gitbutler: installation,
      testedVersion: compat.tested,
      downloadMb: approxDownloadMb(installSource),
      installSource,
      install: progress,
      worktrees: effectiveWorktrees(readPreference(), installation, platform),
      // No platform forces worktrees any more: Local runs on Windows too (adea#325).
      worktreesLocked: false,
      ...(executionMode !== undefined ? { executionMode } : {}),
      consent: persisted.consent,
      // Asked only about a GitButler Adea drives: an older `but` is never run.
      ...(installation.state === 'installed' && installation.supported
        ? { metrics: persisted.metrics }
        : {}),
      sessionBranches: sessions.list().map((r) => ({
        sessionId: r.sessionId,
        branch: r.branch,
        ...(r.problem !== undefined ? { problem: r.problem } : {}),
      })),
    }
  }

  function gitButlerMode(): boolean {
    if (platform === 'win32' || !cli || detection?.state !== 'installed') return false
    return !effectiveWorktrees(readPreference(), toInstallation(detection), platform)
  }

  return {
    async status(options) {
      await refreshDetection(options?.refresh === true)
      return snapshot()
    },
    async install() {
      if (platform === 'win32')
        throw new GitButlerHostError(
          'capability_unavailable',
          'GitButler is not available on Windows'
        )
      const found = await refreshDetection(true)
      if (found.state === 'installed' && found.supported) return snapshot()
      // Checked after the wait: a second ask during it must not replace the running install's Cancel.
      if (progress.state === 'installing') return snapshot()
      // First: a refused save must not leave the install reported as running.
      writePersisted({ consent: 'accepted' })
      const controller = new AbortController()
      abort = controller
      progress = { state: 'installing', phase: 'resolving', percent: 0 }
      running = installer
        .install({
          signal: controller.signal,
          onProgress: (p) => {
            progress = {
              state: 'installing',
              phase: p.phase,
              percent: Math.round(Math.max(0, Math.min(1, p.fraction ?? 0)) * 100),
              ...(p.line ? { line: p.line.slice(0, 512) } : {}),
            }
          },
        })
        .then(async () => {
          await refreshDetection(true)
          progress = { state: 'idle' }
        })
        .catch((error: unknown) => {
          // A cancelled download fails with fetch's own error, not the installer's code.
          progress =
            controller.signal.aborted ||
            (error as { code?: unknown }).code === 'gitbutler_install_cancelled'
              ? { state: 'idle' }
              : {
                  state: 'failed',
                  message:
                    (error instanceof Error ? error.message : String(error)).slice(0, 2048) ||
                    'install failed',
                }
        })
        .finally(() => {
          abort = undefined
        })
      return snapshot()
    },
    async cancelInstall() {
      abort?.abort()
      // The caller stops following the install here, so the reply must be how it ended.
      await running
      return snapshot()
    },
    async setConsent(consent) {
      writePersisted({ consent })
      if (consent === 'skipped' && progress.state === 'failed') progress = { state: 'idle' }
      return snapshot()
    },
    async setMetrics(choice) {
      if (choice === 'off') {
        await refreshDetection(false)
        if (!cli) throw new GitButlerHostError('invalid_state', 'GitButler is not installed')
        try {
          await cli.disableMetrics()
        } catch {
          throw new GitButlerHostError(
            'unavailable',
            "GitButler didn't turn metrics off. Run `but config metrics disable` in a terminal."
          )
        }
      }
      writePersisted({ metrics: choice })
      return snapshot()
    },
    async openApp() {
      await refreshDetection(false)
      if (detection?.state !== 'installed')
        throw new GitButlerHostError('invalid_state', 'GitButler is not installed')
      await launchApp()
      return snapshot()
    },
    gitButlerMode,
    gitWriteGuard(action, repoRoot) {
      if (!gitButlerMode()) return
      // GitButler owns the main checkout only. A new worktree is a folder of its own beside it,
      // so GitButler never blocks one, and a commit inside one is that worktree's own.
      if (action === 'checkout') return
      if (action === 'commit' && repoRoot && isLinkedWorktree(repoRoot)) return
      const what = action === 'commit' ? 'commits' : 'merge-back'
      throw new GitButlerHostError(
        'invalid_state',
        `GitButler manages this checkout, so ADEA doesn't make ${what} here. Use a worktree session for them.`
      )
    },
    cli: () => cli,
    sessions,
  }
}

/** A linked worktree's root holds a `.git` file pointing at the main repository; a checkout, a folder. */
function isLinkedWorktree(root: string): boolean {
  try {
    return lstatSync(join(root, '.git')).isFile()
  } catch {
    return false
  }
}
