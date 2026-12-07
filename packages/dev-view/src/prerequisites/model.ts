// What a prerequisite list shows for one machine and mode, and the bulk "apply to all compatible
// machines" plan. Pure, so Settings › Machines › Execution, onboarding and the new-session menu
// compute the same rows and the same plan from the same reports.
import {
  PREREQUISITE_MODE_REQUIREMENTS,
  prerequisiteModeReport,
  type HostPrerequisiteReport,
  type PrerequisiteId,
  type PrerequisiteMode,
  type PrerequisiteModeReadiness,
  type PrerequisiteStatus,
} from '@adea-ai/types/dev-runtime'

export type PrerequisiteTone = 'success' | 'warning' | 'danger' | 'pending' | 'neutral'

export type PrerequisiteAction =
  | 'install'
  | 'retry'
  | 'cancel'
  | 'defer'
  | 'undefer'
  | 'recheck'
  | 'copy'
  | 'learn'

export type PrerequisiteRow = Readonly<{
  id: PrerequisiteId
  label: string
  required: boolean
  status: PrerequisiteStatus
  stateLabel: string
  tone: PrerequisiteTone
  /** One line under the label: the version, the reason or the job's progress. */
  detail?: string
  /** 0..100 while an install reports progress. */
  percent?: number
  actions: readonly PrerequisiteAction[]
}>

export const PREREQUISITE_LABELS: Readonly<Record<PrerequisiteId, string>> = Object.freeze({
  git: 'Git',
  gitbutler: 'GitButler',
  'docker-sandboxes': 'Docker Sandboxes',
})

function stateLabel(status: PrerequisiteStatus): string {
  if (status.job.state === 'running') return 'Installing'
  switch (status.state) {
    case 'ready':
      return 'Ready'
    case 'unsupported':
      return 'Unsupported'
    case 'failed':
      return 'Failed'
    case 'action_required':
      if (status.reason === 'sign_in') return 'Sign in needed'
      if (status.reason === 'finish_install') return 'Finish install'
      return 'Permission needed'
    case 'missing':
      if (status.deferred) return 'Not now'
      return status.reason === 'outdated' ? 'Update needed' : 'Not installed'
  }
}

function tone(status: PrerequisiteStatus): PrerequisiteTone {
  if (status.job.state === 'running') return 'pending'
  if (status.state === 'ready') return 'success'
  if (status.state === 'failed') return 'danger'
  if (status.state === 'unsupported' || status.deferred) return 'neutral'
  return 'warning'
}

function detail(status: PrerequisiteStatus): string | undefined {
  if (status.job.state === 'running') return status.job.line
  if (status.state === 'ready') return status.version
  return status.message ?? status.lastOutcome?.message
}

/** The actions a row offers, in the order they are drawn. */
export function prerequisiteActions(status: PrerequisiteStatus): readonly PrerequisiteAction[] {
  if (status.job.state === 'running') return ['cancel']
  if (status.state === 'ready') return []
  const actions: PrerequisiteAction[] = []
  if (status.state === 'unsupported') {
    if (status.install.docsUrl) actions.push('learn')
    return actions
  }
  if (status.install.available) actions.push(status.state === 'failed' ? 'retry' : 'install')
  else if (status.install.command) actions.push('copy')
  else if (status.install.docsUrl && status.state !== 'action_required') actions.push('learn')
  actions.push('recheck')
  if (status.state === 'missing' || status.state === 'failed')
    actions.push(status.deferred ? 'undefer' : 'defer')
  return actions
}

/** The rows for a mode: required first, then recommended, each once. */
export function prerequisiteRows(
  report: HostPrerequisiteReport,
  mode: PrerequisiteMode
): readonly PrerequisiteRow[] {
  const { required, recommended } = PREREQUISITE_MODE_REQUIREMENTS[mode]
  const byId = new Map(report.prerequisites.map((item) => [item.id, item]))
  const ids = [...new Set([...required, ...recommended])]
  return ids.flatMap((id) => {
    const status = byId.get(id)
    if (!status) return []
    const text = detail(status)
    return [
      {
        id,
        label: PREREQUISITE_LABELS[id],
        required: required.includes(id),
        status,
        stateLabel: stateLabel(status),
        tone: tone(status),
        ...(text ? { detail: text } : {}),
        ...(status.job.state === 'running' && status.job.percent !== undefined
          ? { percent: status.job.percent }
          : {}),
        actions: prerequisiteActions(status),
      },
    ]
  })
}

/** A mode's readiness on a machine, recomputed from the prerequisites (fail closed). */
export function modeReadiness(
  report: HostPrerequisiteReport | undefined,
  mode: PrerequisiteMode
): PrerequisiteModeReadiness | undefined {
  return report ? prerequisiteModeReport(mode, report.prerequisites).readiness : undefined
}

export type MachineApplyPlan = Readonly<{
  machineId: string
  mode: PrerequisiteMode
  /** True when the machine can run the mode now or after the planned installs. */
  compatible: boolean
  readiness: PrerequisiteModeReadiness | 'unknown'
  /** Required prerequisites ADEA can install there once approved. */
  installs: readonly PrerequisiteId[]
  /** Required prerequisites that need the person's own step there (a command or a sign-in). */
  manual: readonly PrerequisiteId[]
  /** The mode came from a per-machine override, not the bulk choice. */
  overridden: boolean
}>

/**
 * The bulk plan: `mode` for every machine, except where `overrides` names another. A machine
 * that cannot run its mode (unsupported, or no report because it is offline) is marked
 * incompatible and keeps its current default; the others are planned independently.
 */
export function planPrerequisiteApply(
  machines: readonly Readonly<{ machineId: string; report?: HostPrerequisiteReport }>[],
  mode: PrerequisiteMode,
  overrides: Readonly<Record<string, PrerequisiteMode>> = {}
): readonly MachineApplyPlan[] {
  return machines.map(({ machineId, report }) => {
    const target = overrides[machineId] ?? mode
    const overridden = Object.hasOwn(overrides, machineId)
    if (!report)
      return {
        machineId,
        mode: target,
        compatible: false,
        readiness: 'unknown',
        installs: [],
        manual: [],
        overridden,
      }
    const summary = prerequisiteModeReport(target, report.prerequisites)
    const byId = new Map(report.prerequisites.map((item) => [item.id, item]))
    const installs: PrerequisiteId[] = []
    const manual: PrerequisiteId[] = []
    for (const id of summary.blocking) {
      const item = byId.get(id)
      if (!item || item.state === 'unsupported' || item.job.state === 'running') continue
      if (item.install.available && item.state !== 'action_required') installs.push(id)
      else manual.push(id)
    }
    return {
      machineId,
      mode: target,
      compatible: summary.readiness !== 'unsupported',
      readiness: summary.readiness,
      installs,
      manual,
      overridden,
    }
  })
}
