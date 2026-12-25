// GitButler integration wire DTOs (`dev.gitbutler.*`). Adea never bundles GitButler's `but` CLI
// (FSL-1.1-MIT): it uses the user's own install, or, after the user consents, runs GitButler's
// official installer (macOS) or installs GitButler's Flathub app (Linux). With GitButler installed,
// worktrees default OFF and every session works in the main checkout on its own GitButler branch;
// on Windows worktrees stay on and GitButler is unavailable.
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
} from './dev-runtime-validation-internal'
import { EXECUTION_MODES, type ExecutionMode } from './execution-mode'

export const gitButlerChannels = ['adea', 'app', 'brew', 'system'] as const
export type GitButlerChannel = (typeof gitButlerChannels)[number]

export type GitButlerInstallation =
  | Readonly<{
      state: 'installed'
      version: string
      path: string
      channel: GitButlerChannel
      /** At least the minimum version Adea supports. */
      supported: boolean
    }>
  | Readonly<{ state: 'missing' }>
  | Readonly<{ state: 'unavailable'; reason: 'unsupported_platform' }>

export const gitButlerInstallPhases = [
  'resolving',
  'downloading',
  'verifying',
  'installing',
  'done',
] as const
export type GitButlerInstallPhase = (typeof gitButlerInstallPhases)[number]

export type GitButlerInstallProgress =
  | Readonly<{ state: 'idle' }>
  | Readonly<{ state: 'installing'; phase: GitButlerInstallPhase; percent: number; line?: string }>
  | Readonly<{ state: 'failed'; message: string }>

export type GitButlerConsent = 'pending' | 'skipped' | 'accepted'

/**
 * GitButler's own usage metrics (#319): `but` sends them to eu.i.posthog.com unless they are turned
 * off in GitButler, and has no environment variable to turn them off. Adea asks once: 'pending'
 * until the person picks Turn off (Adea ran `but config metrics disable`) or Keep.
 */
export const gitButlerMetricsChoices = ['pending', 'off', 'kept'] as const
export type GitButlerMetricsChoice = (typeof gitButlerMetricsChoices)[number]

export const gitButlerInstallSources = ['installer', 'flathub'] as const
export type GitButlerInstallSource = (typeof gitButlerInstallSources)[number]

export type GitButlerSessionBranch = Readonly<{
  sessionId: string
  branch: string
  /** Why the last turn's work, or part of it, is not on the branch. Absent once a commit lands. */
  problem?: string
}>

export type GitButlerState = Readonly<{
  gitbutler: GitButlerInstallation
  /** The version Adea asks GitButler's installer for. */
  testedVersion: string
  /** Approximate download, for the consent caption. */
  downloadMb: number
  /**
   * Where Install gets GitButler: its official installer (macOS), or its verified Flathub app
   * installed with Flatpak (Linux). Absent from older hosts, which means the installer.
   */
  installSource?: GitButlerInstallSource
  install: GitButlerInstallProgress
  /**
   * Effective Worktrees switch. The choice is the `worktrees` desktop preference ('auto' | 'on' |
   * 'off'); 'auto' is OFF when a supported GitButler is installed and ON otherwise. Windows is always ON.
   */
  worktrees: boolean
  /** Windows: worktrees cannot be turned off. */
  worktreesLocked: boolean
  /**
   * The machine's stored default execution mode (Settings › Machines › Execution, adea#325);
   * absent while none was chosen, when `worktrees` is what the legacy switch means here.
   */
  executionMode?: ExecutionMode
  consent: GitButlerConsent
  /** The metrics question's answer. Absent from older hosts, which never ask. */
  metrics?: GitButlerMetricsChoice
  /** The GitButler branch Adea created for each live session (worktrees OFF). */
  sessionBranches: readonly GitButlerSessionBranch[]
}>

const BRANCH = /^[A-Za-z0-9._/-]{1,200}$/

function decodeInstallation(value: unknown, path: string): void {
  const item = record(value, path)
  literal(item.state, ['installed', 'missing', 'unavailable'], `${path}.state`)
  if (item.state === 'installed') {
    exactKeys(item, ['state', 'version', 'path', 'channel', 'supported'], [], path)
    stringValue(item.version, `${path}.version`, 1, 64)
    stringValue(item.path, `${path}.path`, 1, 4096)
    literal(item.channel, gitButlerChannels, `${path}.channel`)
    literal(item.supported, [true, false], `${path}.supported`)
  } else if (item.state === 'missing') exactKeys(item, ['state'], [], path)
  else {
    exactKeys(item, ['state', 'reason'], [], path)
    literal(item.reason, ['unsupported_platform'], `${path}.reason`)
  }
}

function decodeInstall(value: unknown, path: string): void {
  const item = record(value, path)
  literal(item.state, ['idle', 'installing', 'failed'], `${path}.state`)
  if (item.state === 'idle') exactKeys(item, ['state'], [], path)
  else if (item.state === 'installing') {
    exactKeys(item, ['state', 'phase', 'percent'], ['line'], path)
    literal(item.phase, gitButlerInstallPhases, `${path}.phase`)
    integerValue(item.percent, `${path}.percent`, 0, 100)
    if (item.line !== undefined) stringValue(item.line, `${path}.line`, 0, 512)
  } else {
    exactKeys(item, ['state', 'message'], [], path)
    stringValue(item.message, `${path}.message`, 1, 2048)
  }
}

export function decodeGitButlerState(value: unknown, path = 'reply.value'): GitButlerState {
  const item = record(value, path)
  exactKeys(
    item,
    [
      'gitbutler',
      'testedVersion',
      'downloadMb',
      'install',
      'worktrees',
      'worktreesLocked',
      'consent',
      'sessionBranches',
    ],
    ['installSource', 'metrics', 'executionMode'],
    path
  )
  decodeInstallation(item.gitbutler, `${path}.gitbutler`)
  stringValue(item.testedVersion, `${path}.testedVersion`, 1, 64)
  integerValue(item.downloadMb, `${path}.downloadMb`, 0, 10_000)
  if (item.installSource !== undefined)
    literal(item.installSource, gitButlerInstallSources, `${path}.installSource`)
  decodeInstall(item.install, `${path}.install`)
  literal(item.worktrees, [true, false], `${path}.worktrees`)
  literal(item.worktreesLocked, [true, false], `${path}.worktreesLocked`)
  literal(item.consent, ['pending', 'skipped', 'accepted'], `${path}.consent`)
  if (item.metrics !== undefined) literal(item.metrics, gitButlerMetricsChoices, `${path}.metrics`)
  if (item.executionMode !== undefined)
    literal(item.executionMode, EXECUTION_MODES, `${path}.executionMode`)
  if (!Array.isArray(item.sessionBranches) || item.sessionBranches.length > 1024)
    fail(`${path}.sessionBranches`, 'expected an array of at most 1024 items')
  item.sessionBranches.forEach((entry, index) => {
    const at = `${path}.sessionBranches[${index}]`
    const branch = record(entry, at)
    exactKeys(branch, ['sessionId', 'branch'], ['problem'], at)
    stringValue(branch.sessionId, `${at}.sessionId`, 1, 256)
    if (typeof branch.branch !== 'string' || !BRANCH.test(branch.branch))
      fail(`${at}.branch`, 'expected a branch name')
    if (branch.problem !== undefined) stringValue(branch.problem, `${at}.problem`, 1, 500)
  })
  return value as GitButlerState
}
