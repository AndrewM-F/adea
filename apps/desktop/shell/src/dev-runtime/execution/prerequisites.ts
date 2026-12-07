// This machine's prerequisite service (adea#330) as the execution contract's
// `MachinePrerequisites` (adea#325), for the Local and Worktree providers. One answer for every
// surface: the providers read the same report Settings › Machines › Execution shows, and an install
// they start is the same approved job.
import {
  prerequisiteIds,
  PREREQUISITE_MODE_REQUIREMENTS,
  prerequisiteModes,
  type HostPrerequisiteReport,
  type PrerequisiteId,
  type PrerequisiteStatus,
} from '../../../../../../packages/types/src/dev-runtime-prerequisites'
import type { ExecutionMode } from '../../../../../../packages/types/src/execution-mode'
import type {
  MachinePrerequisite,
  MachinePrerequisites,
  MachinePrerequisiteSnapshot,
} from '../../../../../../packages/types/src/machine-prerequisites'
import type { PrerequisiteService } from '../../prerequisites/service'

const LABELS: Readonly<Record<PrerequisiteId, string>> = {
  git: 'Git',
  gitbutler: 'GitButler',
  'docker-sandboxes': 'Docker Sandboxes',
}

function modesWhere(id: PrerequisiteId, list: 'required' | 'recommended'): ExecutionMode[] {
  return prerequisiteModes.filter((mode) =>
    (PREREQUISITE_MODE_REQUIREMENTS[mode][list] as readonly PrerequisiteId[]).includes(id)
  )
}

function stateOf(status: PrerequisiteStatus): MachinePrerequisite['state'] {
  if (status.job.state === 'running') return 'installing'
  if (status.state === 'ready') return 'ready'
  if (status.state === 'unsupported') return 'unsupported'
  if (status.state === 'failed') return 'failed'
  if (status.state === 'missing' && status.reason === 'outdated') return 'outdated'
  // Missing, or a step only the person can take first (a permission, a sign-in).
  return 'missing'
}

function snapshotOf(
  machineId: string,
  report: HostPrerequisiteReport
): MachinePrerequisiteSnapshot {
  return {
    machineId,
    observedAt: report.observedAt,
    items: report.prerequisites.map((status) => ({
      id: status.id,
      label: LABELS[status.id],
      requiredFor: modesWhere(status.id, 'required'),
      recommendedFor: modesWhere(status.id, 'recommended'),
      state: stateOf(status),
      ...(status.version ? { version: status.version } : {}),
      ...(status.message ? { detail: status.message } : {}),
      ...(status.job.state === 'running' && status.job.percent !== undefined
        ? { percent: status.job.percent }
        : {}),
      installable: status.install.available,
    })),
  }
}

/** The host's prerequisite service, answering for this machine only. */
export function machinePrerequisitesOf(
  service: Pick<PrerequisiteService, 'status' | 'install' | 'cancel'>,
  ownMachineId: string
): MachinePrerequisites {
  const known = (machineId: string, id?: string): PrerequisiteId | undefined => {
    if (machineId !== ownMachineId)
      throw new Error('prerequisites are read on the machine they belong to')
    if (id === undefined) return undefined
    const match = prerequisiteIds.find((entry) => entry === id)
    if (!match) throw new Error(`unknown prerequisite ${id}`)
    return match
  }
  return {
    async read(machineId, options) {
      known(machineId)
      options?.signal?.throwIfAborted()
      return snapshotOf(machineId, await service.status({ refresh: options?.refresh === true }))
    },
    async install(machineId, prerequisiteId) {
      const id = known(machineId, prerequisiteId)!
      return snapshotOf(machineId, await service.install(id))
    },
    async cancel(machineId, prerequisiteId) {
      const id = known(machineId, prerequisiteId)!
      return snapshotOf(machineId, await service.cancel(id))
    },
  }
}
