// Pure harness-status presentation model (#400): the truthful projection of
// HarnessRun / AcpConnection / inventory facts for the Agents pane.
//
// Precedence and labels are pure and component-free so tests can pin them.
// The model never invents state: an `unknown` run renders as unknown, a
// missing run renders as idle, and a fallback-only projection is labelled as
// such instead of masquerading as structured. Donor influence (Orca's
// status-OSC precedence, MIT, revision 403b62a8d8f) is conceptual only —
// authority here derives from canonical RuntimeSession/HarnessRun generation
// facts carried through the gate, never from raw terminal bytes.
import type {
  AcpConnection,
  HarnessPreference,
  HarnessRun,
  HarnessRunState,
  RuntimeConnectionInventorySnapshot,
} from '@adea-ai/types/dev-runtime'
import { harnessInstallChecked } from '@adea-ai/types/machine-harness'
import { shownRunState } from '../resources/activity-model'

/** How often an open pane reads the runs again: nothing tells it when an agent ends by itself. */
export const HARNESS_RUNS_POLL_MS = 5_000

export type HarnessStatusTone = 'neutral' | 'progress' | 'success' | 'failure' | 'unknown'

export type HarnessStatusView = Readonly<{
  /** The active run's state, or 'idle' when no run exists. */
  state: HarnessRunState | 'idle'
  /** Full accessible label; never a bare color/tone. */
  label: string
  tone: HarnessStatusTone
  /** The active run when one exists (drives resume/cancel affordances). */
  run?: HarnessRun
  /** True when the only live transport is a terminal transcript fallback. */
  terminalFallback: boolean
}>

const STATE_LABELS: Readonly<
  Record<HarnessRunState | 'idle', { label: string; tone: HarnessStatusTone }>
> = {
  idle: { label: 'No harness run', tone: 'neutral' },
  resolving: { label: 'Harness resolving installation', tone: 'progress' },
  starting: { label: 'Harness starting', tone: 'progress' },
  working: { label: 'Harness working', tone: 'success' },
  awaiting_input: { label: 'Harness awaiting your input', tone: 'progress' },
  awaiting_approval: { label: 'Harness awaiting approval', tone: 'progress' },
  completed: { label: 'Harness completed', tone: 'success' },
  failed: { label: 'Harness failed', tone: 'failure' },
  cancelled: { label: 'Harness cancelled', tone: 'neutral' },
  disconnected: { label: 'Harness disconnected', tone: 'failure' },
  unknown: { label: 'Harness state unknown', tone: 'unknown' },
}

/** Precedence for surfacing a run: live runs first, then recency. */
export function selectActiveRun(runs: readonly HarnessRun[]): HarnessRun | undefined {
  const live = runs.filter((run) => !isTerminalView(run.state))
  if (live.length > 0) {
    return live.toSorted((left, right) =>
      (right.startedAt ?? '').localeCompare(left.startedAt ?? '')
    )[0]
  }
  return runs.toSorted((left, right) =>
    (right.startedAt ?? '').localeCompare(left.startedAt ?? '')
  )[0]
}

function isTerminalView(state: HarnessRunState): boolean {
  return (
    state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'disconnected'
  )
}

export function harnessStatusLabel(state: HarnessRunState | 'idle'): string {
  return STATE_LABELS[state].label
}

/**
 * Projects the session's harness status. A live run whose only transport is
 * a closed/failed ACP connection surfaces `terminalFallback` so the UI can
 * offer jump-to-terminal instead of implying structured events exist.
 */
export function deriveHarnessStatus(
  runs: readonly HarnessRun[],
  connections: readonly AcpConnection[] = []
): HarnessStatusView {
  const run = selectActiveRun(runs)
  if (!run) {
    return {
      state: 'idle',
      label: harnessStatusLabel('idle'),
      tone: 'neutral',
      terminalFallback: false,
    }
  }
  const base = STATE_LABELS[shownRunState(run)]
  const liveConnection = connections.find(
    (connection) =>
      connection.runtimeSessionId === run.runtimeSessionId && connection.state === 'ready'
  )
  const terminalFallback = run.state === 'starting' || (run.state === 'working' && !liveConnection)
  return {
    state: run.state,
    label: base.label,
    tone: base.tone,
    run,
    terminalFallback,
  }
}

/** Run states a resume can start a new generation from. */
const RESUMABLE_STATES: readonly HarnessRunState[] = [
  'disconnected',
  'completed',
  'failed',
  'cancelled',
]

export const RESUME_UNSUPPORTED_COPY = 'This harness cannot resume a run'
export const RESUME_UNRECORDED_COPY = 'This run recorded no conversation to resume'

/** Whether a run recorded no conversation, so nothing can reopen it: the runtime refuses it. */
export function lacksConversation(run: Pick<HarnessRun, 'nativeConversationId'>): boolean {
  return run.nativeConversationId === undefined
}

/**
 * Whether the pane offers Resume for `run`: nothing for a run that cannot be resumed from its
 * state, and a plain reason instead of the control when the run's harness does not declare
 * `resume`. An installation the inventory does not list is left to the runtime, which refuses
 * the resume itself.
 */
export function harnessResume(
  run: HarnessRun | undefined,
  inventoryRows: readonly Pick<HarnessInventoryRow, 'installationId' | 'capabilities'>[] = []
): Readonly<{ kind: 'available' }> | Readonly<{ kind: 'unavailable'; reason: string }> | undefined {
  if (!run || !RESUMABLE_STATES.includes(run.state)) return undefined
  // A stopped run reopens when it holds a conversation; without one there is nothing to explain.
  if (run.state === 'cancelled' && lacksConversation(run)) return undefined
  const row = inventoryRows.find((candidate) => candidate.installationId === run.installationId)
  if (row && !row.capabilities.includes('resume'))
    return { kind: 'unavailable', reason: RESUME_UNSUPPORTED_COPY }
  if (lacksConversation(run)) return { kind: 'unavailable', reason: RESUME_UNRECORDED_COPY }
  return { kind: 'available' }
}

export type InstallationDisplayState =
  | 'ready'
  | 'disabled'
  | 'auth_required'
  | 'unhealthy'
  | 'unchecked'
  | 'not_installed'

/**
 * The Agents pane's harness-inventory row state: discovered facts joined with
 * the user preference. Each distinction from the issue's acceptance criteria
 * renders distinctly (installed/missing, auth-required, incompatible/update
 * surfaces stay with discovery; enabled/disabled/default live here).
 */
export function installationDisplayState(input: {
  preference: HarnessPreference | undefined
  installationId: string
  /** Discovered facts from the M10 inventory; absent = not installed. */
  discovered?: {
    auth: 'ready' | 'required' | 'expired' | 'unknown'
    health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
    /** False for an install found on disk but never run (`harnessInstallChecked`). */
    checked?: boolean
  }
}): InstallationDisplayState {
  if (input.preference && !input.preference.enabled) return 'disabled'
  if (!input.discovered) return 'not_installed'
  if (input.discovered.auth !== 'ready') return 'auth_required'
  // Never run, so its health is not known: a neutral state until a rescan checks it.
  if (input.discovered.checked === false) return 'unchecked'
  if (input.discovered.health !== 'healthy') return 'unhealthy'
  return 'ready'
}

export const INSTALLATION_STATE_LABELS: Readonly<Record<InstallationDisplayState, string>> = {
  ready: 'Ready',
  disabled: 'Disabled',
  auth_required: 'Authentication required',
  unhealthy: 'Unhealthy',
  unchecked: 'Not checked yet',
  not_installed: 'Not installed',
}

/** True when this preference is the effective global default. */
export function isGlobalDefault(preference: HarnessPreference | undefined): boolean {
  return (
    preference?.default === true &&
    preference?.enabled === true &&
    preference.projectId === undefined
  )
}

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  native: 'Native',
  models: 'Models',
  slash_commands: 'Slash commands',
  resume: 'Resume',
  usage: 'Usage',
  cancel_confirmed: 'Confirmed stop',
  acp: 'ACP',
  pty: 'Terminal',
}

/** A capability id as a chip label; ids the model does not know stay readable. */
export function capabilityLabel(capability: string): string {
  const known = CAPABILITY_LABELS[capability]
  if (known) return known
  const spaced = capability.replaceAll(/[_.]+/g, ' ').trim()
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

const UNSUPPORTED_CONTROL_LABELS: Readonly<Record<string, string>> = {
  steer_unsupported: 'mid-turn steering',
  timed_wake_unsupported: 'timed wake',
  locked_read_only_unsupported: 'locked read-only',
}

/** The controls a harness says no route of it has, as one short line; undefined with none named. */
export function unsupportedControlsLabel(limitations: readonly string[]): string | undefined {
  const names = limitations.flatMap((id) => UNSUPPORTED_CONTROL_LABELS[id] ?? [])
  if (names.length === 0) return undefined
  const last = names.at(-1)!
  return `No ${names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${last}` : last}`
}

export type HarnessInventoryRow = Readonly<{
  installationId: string
  /** The harness family (claude-code, codex, ...), the unit of a device default. */
  family: string
  name: string
  version?: string
  state: InstallationDisplayState
  stateLabel: string
  /** Capability chips exactly as the backend reported them, no inference. */
  capabilities: readonly string[]
  /** Controls no route of this harness has, as one line (`unsupportedControlsLabel`). */
  unsupported?: string
  /** Typed eligibility blocker messages (why a launch would be refused). */
  blockers: readonly string[]
  /** The device-wide default: every workspace without its own uses this. */
  isDeviceDefault: boolean
  /** This workspace's own default, overriding the device default. */
  isWorkspaceDefault: boolean
  enabled: boolean
  /** The backend's launch eligibility; false carries its blockers. */
  eligible: boolean
  /** True when it can be made the device default right now. */
  canMakeDeviceDefault: boolean
  /** True when it can be made this workspace's default right now. */
  canUseInWorkspace: boolean
  /** Claude Code only: the person can opt this workspace in to their own Claude settings. */
  offersNativeSettings: boolean
  /** This workspace loads the person's own settings for this harness (off unless opted in). */
  nativeSettings: boolean
  stale: boolean
}>

/** A workspace-level preference the user expressed (not the synthesized fallback). */
function workspaceChoice(
  preferences: readonly HarnessPreference[],
  installationId: string
): HarnessPreference | undefined {
  return preferences.find(
    (preference) =>
      preference.harnessInstallationId === installationId &&
      preference.projectId === undefined &&
      preference.rootDefault !== true
  )
}

/**
 * The selector's rows: every installation the backend reports (the
 * `dev.harness.inventory` read). Nothing is guessed: an empty inventory is an
 * empty list.
 */
export function buildHarnessInventoryRows(input: {
  inventory: Pick<RuntimeConnectionInventorySnapshot, 'items' | 'freshness'> | undefined
  preferences: readonly HarnessPreference[]
  /** The device default family from `dev.harness.deviceDefault`, if set. */
  deviceDefaultFamily?: string | undefined
}): readonly HarnessInventoryRow[] {
  const items = input.inventory?.items ?? []
  const build = (base: {
    installationId: string
    family: string
    name: string
    version?: string
    discovered?: {
      auth: 'ready' | 'required' | 'expired' | 'unknown'
      health: 'healthy' | 'degraded' | 'unhealthy' | 'unknown'
      checked: boolean
    }
    capabilities: readonly string[]
    limitations: readonly string[]
    blockers: readonly string[]
    eligible: boolean
    stale: boolean
  }): HarnessInventoryRow => {
    const choice = workspaceChoice(input.preferences, base.installationId)
    const state = installationDisplayState({
      preference: choice,
      installationId: base.installationId,
      ...(base.discovered ? { discovered: base.discovered } : {}),
    })
    const isDeviceDefault = input.deviceDefaultFamily === base.family
    const isWorkspaceDefault = isGlobalDefault(choice)
    const unsupported = unsupportedControlsLabel(base.limitations)
    const usable = state === 'ready' && base.eligible
    return {
      installationId: base.installationId,
      family: base.family,
      name: base.name,
      ...(base.version !== undefined ? { version: base.version } : {}),
      state,
      stateLabel: INSTALLATION_STATE_LABELS[state],
      capabilities: base.capabilities,
      ...(unsupported !== undefined ? { unsupported } : {}),
      blockers: base.blockers,
      isDeviceDefault,
      isWorkspaceDefault,
      enabled: choice?.enabled ?? true,
      eligible: base.eligible,
      canMakeDeviceDefault: usable && !isDeviceDefault,
      canUseInWorkspace: usable && !isWorkspaceDefault,
      offersNativeSettings: base.family === 'claude-code',
      nativeSettings: choice?.nativeSettings === true,
      stale: base.stale,
    }
  }
  const rows: HarnessInventoryRow[] = items.map((entry, index) =>
    build({
      installationId: entry.id,
      family: entry.family,
      name: entry.displayName,
      ...(entry.version !== undefined ? { version: entry.version } : {}),
      discovered: { auth: entry.auth, health: entry.health, checked: harnessInstallChecked(entry) },
      capabilities: entry.capabilities,
      limitations: entry.limitations ?? [],
      blockers: entry.eligibility.blockers.map((blocker) => blocker.message),
      eligible: entry.eligibility.eligible,
      stale: input.inventory?.freshness[index] === 'stale',
    })
  )
  return rows
}

export type HarnessDefaultSummary = Readonly<{
  /** Which rule decides a new session's harness. */
  source: 'workspace' | 'device' | 'fallback' | 'none'
  /** The harness a new session starts with, when it is known. */
  name?: string
  /** The device default's name when a workspace default overrides it. */
  overriddenDeviceName?: string
  /** The device default is set but is not installed and ready here. */
  deviceDefaultMissing: boolean
  /**
   * The workspace default is stored but its harness is not installed and ready
   * here, so a launch is refused rather than substituted. Only ever true with
   * `source: 'workspace'`; the override stays visible and clearable.
   */
  workspaceOverrideUnavailable?: true
}>

/** A harness that can start a session now: ready here and launch-eligible. */
const isLaunchable = (row: HarnessInventoryRow | undefined): row is HarnessInventoryRow =>
  row !== undefined && row.state === 'ready' && row.eligible

/** The workspace override the user stored, whether or not its harness is still listed. */
export function storedWorkspaceDefault(
  preferences: readonly HarnessPreference[]
): HarnessPreference | undefined {
  return preferences.find(
    (preference) => isGlobalDefault(preference) && preference.rootDefault !== true
  )
}

/**
 * Which harness a new session in this workspace starts with, in the backend's
 * own order: workspace default, then device default, then the person's own
 * Pi as the fallback. A default that is not usable here is reported as unavailable,
 * never substituted, and a workspace default whose installation has vanished
 * is still the workspace default (the backend keeps refusing on it).
 */
export function summarizeHarnessDefault(input: {
  rows: readonly HarnessInventoryRow[]
  preferences: readonly HarnessPreference[]
  deviceDefaultFamily?: string | undefined
}): HarnessDefaultSummary {
  const deviceRows = input.rows.filter((row) => row.isDeviceDefault)
  const deviceRow = deviceRows.find(isLaunchable) ?? deviceRows[0]
  const deviceUsable = isLaunchable(deviceRow)
  const deviceDefaultMissing = input.deviceDefaultFamily !== undefined && !deviceUsable
  const workspaceRow = input.rows.find((row) => row.isWorkspaceDefault)
  if (workspaceRow || storedWorkspaceDefault(input.preferences)) {
    return {
      source: 'workspace',
      ...(workspaceRow ? { name: workspaceRow.name } : {}),
      ...(deviceRow && !workspaceRow?.isDeviceDefault
        ? { overriddenDeviceName: deviceRow.name }
        : {}),
      deviceDefaultMissing,
      ...(isLaunchable(workspaceRow) ? {} : { workspaceOverrideUnavailable: true as const }),
    }
  }
  if (input.deviceDefaultFamily !== undefined) {
    return deviceUsable
      ? { source: 'device', name: deviceRow.name, deviceDefaultMissing: false }
      : { source: 'none', deviceDefaultMissing: true }
  }
  const pi = input.rows.find((row) => row.family === 'pi' && isLaunchable(row))
  if (pi) return { source: 'fallback', name: pi.name, deviceDefaultMissing: false }
  return { source: 'none', deviceDefaultMissing: false }
}
