// Per-machine execution prerequisites (`dev.prerequisites.*`, adea#330): Git, the optional
// GitButler integration and Docker Sandboxes (`sbx`), detected and installed on the machine that
// runs the sessions, never on the device that shows the UI. Every reply is a
// `HostPrerequisiteReport` for the machine that answered; a controller asks another machine through
// the peer route keyed by that machine's id.
//
// A mode is ready only when every prerequisite it requires reports `ready`. A deferred, failed,
// cancelled or still-running install never makes a mode ready, and a recommended prerequisite
// (GitButler for Local) never blocks one.
import {
  exactKeys,
  fail,
  integerValue,
  literal,
  record,
  stringValue,
  timestamp,
} from './dev-runtime-validation-internal'

export const prerequisiteIds = ['git', 'gitbutler', 'docker-sandboxes'] as const
export type PrerequisiteId = (typeof prerequisiteIds)[number]

/** The execution modes (#325). Remote is a location, not a mode. */
export const prerequisiteModes = ['local', 'worktree', 'sandbox'] as const
export type PrerequisiteMode = (typeof prerequisiteModes)[number]

/**
 * - `missing`: not installed, or older than ADEA supports; `install.available` says whether ADEA
 *   can install it here after the person approves.
 * - `unsupported`: this machine cannot run it (OS, version, CPU or virtualization).
 * - `action_required`: installed or installable, but a person must act first: grant a permission,
 *   sign in, finish an OS installer or run an elevated command.
 * - `ready`: installed, supported and usable.
 * - `failed`: the last install or check failed; retry is possible.
 */
export const prerequisiteStates = [
  'missing',
  'unsupported',
  'action_required',
  'ready',
  'failed',
] as const
export type PrerequisiteState = (typeof prerequisiteStates)[number]

/** Why a prerequisite is in its state, for copy and remediation; absent when `ready`. */
export const prerequisiteReasons = [
  'not_installed',
  'outdated',
  'platform',
  'os_version',
  'architecture',
  'virtualization',
  'permission',
  'sign_in',
  'elevation',
  'finish_install',
  'probe_failed',
  'install_failed',
  'install_timeout',
] as const
export type PrerequisiteReason = (typeof prerequisiteReasons)[number]

/** Where an approved install comes from (see the platform matrix in the spec). */
export const prerequisiteInstallSources = [
  'xcode-clt',
  'winget',
  'homebrew',
  'gitbutler-installer',
  'flathub',
  'manual',
] as const
export type PrerequisiteInstallSource = (typeof prerequisiteInstallSources)[number]

export type PrerequisiteInstall = Readonly<{
  /** ADEA can run the install on this machine once the person approves it. */
  available: boolean
  source?: PrerequisiteInstallSource
  /**
   * The exact command for a step ADEA does not run itself (an elevated package install or group
   * change). Shown for the person to copy; never executed by ADEA.
   */
  command?: string
  /** The vendor's install page. */
  docsUrl?: string
}>

export const prerequisiteJobPhases = [
  'preparing',
  'downloading',
  'verifying',
  'installing',
] as const
export type PrerequisiteJobPhase = (typeof prerequisiteJobPhases)[number]

export type PrerequisiteJob =
  | Readonly<{ state: 'idle' }>
  | Readonly<{
      state: 'running'
      phase: PrerequisiteJobPhase
      /** 0..100 when the installer reports progress. */
      percent?: number
      /** The installer's last line, at most 512 characters. */
      line?: string
      startedAt: string
    }>

export type PrerequisiteOutcome = Readonly<{
  result: 'succeeded' | 'failed' | 'cancelled'
  at: string
  message?: string
}>

export type PrerequisiteStatus = Readonly<{
  id: PrerequisiteId
  state: PrerequisiteState
  reason?: PrerequisiteReason
  /** One short sentence for the person; never raw installer output. */
  message?: string
  version?: string
  minimumVersion?: string
  install: PrerequisiteInstall
  job: PrerequisiteJob
  /** The person chose Not now on this machine. Never makes a mode ready. */
  deferred: boolean
  lastOutcome?: PrerequisiteOutcome
}>

export const prerequisiteModeReadinesses = [
  'ready',
  'needs_setup',
  'installing',
  'failed',
  'deferred',
  'unsupported',
] as const
export type PrerequisiteModeReadiness = (typeof prerequisiteModeReadinesses)[number]

export type PrerequisiteModeReport = Readonly<{
  mode: PrerequisiteMode
  readiness: PrerequisiteModeReadiness
  required: readonly PrerequisiteId[]
  recommended: readonly PrerequisiteId[]
  /** Required prerequisites that are not ready, in `required` order. */
  blocking: readonly PrerequisiteId[]
}>

export const prerequisiteHostPlatforms = ['darwin', 'linux', 'win32', 'other'] as const
export type PrerequisiteHostPlatform = (typeof prerequisiteHostPlatforms)[number]

export type HostPrerequisiteReport = Readonly<{
  host: Readonly<{ platform: PrerequisiteHostPlatform; arch: string; osVersion?: string }>
  observedAt: string
  prerequisites: readonly PrerequisiteStatus[]
  modes: readonly PrerequisiteModeReport[]
}>

/** What each mode needs. Local works in any folder; Git and GitButler only improve it. */
export const PREREQUISITE_MODE_REQUIREMENTS: Readonly<
  Record<
    PrerequisiteMode,
    Readonly<{ required: readonly PrerequisiteId[]; recommended: readonly PrerequisiteId[] }>
  >
> = Object.freeze({
  local: Object.freeze({ required: [], recommended: ['git', 'gitbutler'] as const }),
  worktree: Object.freeze({ required: ['git'] as const, recommended: [] }),
  sandbox: Object.freeze({
    required: ['docker-sandboxes'] as const,
    recommended: ['git'] as const,
  }),
})

/**
 * A mode's readiness from its prerequisites. Ready only when every required one is ready; the
 * worst required state wins otherwise: unsupported, then installing, failed, deferred, needs setup.
 * A required prerequisite absent from `items` counts as missing (fail closed).
 */
export function prerequisiteModeReport(
  mode: PrerequisiteMode,
  items: readonly PrerequisiteStatus[]
): PrerequisiteModeReport {
  const { required, recommended } = PREREQUISITE_MODE_REQUIREMENTS[mode]
  const byId = new Map(items.map((item) => [item.id, item]))
  const blockers = required.flatMap((id) => {
    const item = byId.get(id)
    return item?.state === 'ready' ? [] : [{ id, item }]
  })
  const any = (test: (item: PrerequisiteStatus | undefined) => boolean) =>
    blockers.some(({ item }) => test(item))
  const readiness: PrerequisiteModeReadiness =
    blockers.length === 0
      ? 'ready'
      : any((item) => item?.state === 'unsupported')
        ? 'unsupported'
        : any((item) => item?.job.state === 'running')
          ? 'installing'
          : any((item) => item?.state === 'failed')
            ? 'failed'
            : any((item) => item?.deferred === true)
              ? 'deferred'
              : 'needs_setup'
  return { mode, readiness, required, recommended, blocking: blockers.map(({ id }) => id) }
}

const SAFE_URL = /^https:\/\/[A-Za-z0-9.-]+(?:\/[\x21-\x7e]*)?$/

function decodeInstall(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['available'], ['source', 'command', 'docsUrl'], path)
  literal(item.available, [true, false], `${path}.available`)
  if (item.source !== undefined) literal(item.source, prerequisiteInstallSources, `${path}.source`)
  if (item.command !== undefined) stringValue(item.command, `${path}.command`, 1, 1024)
  if (
    item.docsUrl !== undefined &&
    !SAFE_URL.test(stringValue(item.docsUrl, `${path}.docsUrl`, 1, 512))
  )
    fail(`${path}.docsUrl`, 'expected an https URL')
}

function decodeJob(value: unknown, path: string): void {
  const item = record(value, path)
  literal(item.state, ['idle', 'running'], `${path}.state`)
  if (item.state === 'idle') {
    exactKeys(item, ['state'], [], path)
    return
  }
  exactKeys(item, ['state', 'phase', 'startedAt'], ['percent', 'line'], path)
  literal(item.phase, prerequisiteJobPhases, `${path}.phase`)
  if (item.percent !== undefined) integerValue(item.percent, `${path}.percent`, 0, 100)
  if (item.line !== undefined) stringValue(item.line, `${path}.line`, 0, 512)
  timestamp(item.startedAt, `${path}.startedAt`)
}

function decodeOutcome(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['result', 'at'], ['message'], path)
  literal(item.result, ['succeeded', 'failed', 'cancelled'], `${path}.result`)
  timestamp(item.at, `${path}.at`)
  if (item.message !== undefined) stringValue(item.message, `${path}.message`, 1, 2048)
}

function decodeStatus(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(
    item,
    ['id', 'state', 'install', 'job', 'deferred'],
    ['reason', 'message', 'version', 'minimumVersion', 'lastOutcome'],
    path
  )
  literal(item.id, prerequisiteIds, `${path}.id`)
  literal(item.state, prerequisiteStates, `${path}.state`)
  if (item.reason !== undefined) literal(item.reason, prerequisiteReasons, `${path}.reason`)
  if (item.state === 'ready' && item.reason !== undefined)
    fail(`${path}.reason`, 'a ready prerequisite has no reason')
  if (item.message !== undefined) stringValue(item.message, `${path}.message`, 1, 2048)
  if (item.version !== undefined) stringValue(item.version, `${path}.version`, 1, 64)
  if (item.minimumVersion !== undefined)
    stringValue(item.minimumVersion, `${path}.minimumVersion`, 1, 64)
  decodeInstall(item.install, `${path}.install`)
  decodeJob(item.job, `${path}.job`)
  literal(item.deferred, [true, false], `${path}.deferred`)
  if (item.lastOutcome !== undefined) decodeOutcome(item.lastOutcome, `${path}.lastOutcome`)
}

function decodeModeReport(value: unknown, path: string): void {
  const item = record(value, path)
  exactKeys(item, ['mode', 'readiness', 'required', 'recommended', 'blocking'], [], path)
  literal(item.mode, prerequisiteModes, `${path}.mode`)
  literal(item.readiness, prerequisiteModeReadinesses, `${path}.readiness`)
  for (const key of ['required', 'recommended', 'blocking'] as const) {
    const list = item[key]
    if (!Array.isArray(list) || list.length > prerequisiteIds.length)
      fail(`${path}.${key}`, 'expected a short array of prerequisite ids')
    list.forEach((id, index) => literal(id, prerequisiteIds, `${path}.${key}[${index}]`))
  }
}

export function decodeHostPrerequisiteReport(
  value: unknown,
  path = 'reply.value'
): HostPrerequisiteReport {
  const item = record(value, path)
  exactKeys(item, ['host', 'observedAt', 'prerequisites', 'modes'], [], path)
  const host = record(item.host, `${path}.host`)
  exactKeys(host, ['platform', 'arch'], ['osVersion'], `${path}.host`)
  literal(host.platform, prerequisiteHostPlatforms, `${path}.host.platform`)
  stringValue(host.arch, `${path}.host.arch`, 1, 32)
  if (host.osVersion !== undefined) stringValue(host.osVersion, `${path}.host.osVersion`, 1, 64)
  timestamp(item.observedAt, `${path}.observedAt`)
  if (!Array.isArray(item.prerequisites) || item.prerequisites.length > prerequisiteIds.length)
    fail(`${path}.prerequisites`, 'expected at most one entry per prerequisite')
  const seen = new Set<unknown>()
  item.prerequisites.forEach((entry, index) => {
    decodeStatus(entry, `${path}.prerequisites[${index}]`)
    const id = (entry as { id: unknown }).id
    if (seen.has(id)) fail(`${path}.prerequisites[${index}].id`, 'duplicate prerequisite')
    seen.add(id)
  })
  if (!Array.isArray(item.modes) || item.modes.length > prerequisiteModes.length)
    fail(`${path}.modes`, 'expected at most one entry per mode')
  item.modes.forEach((entry, index) => decodeModeReport(entry, `${path}.modes[${index}]`))
  return value as HostPrerequisiteReport
}
