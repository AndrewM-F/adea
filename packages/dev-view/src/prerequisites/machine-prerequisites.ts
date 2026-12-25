/*
 * The execution modes' view of prerequisites (adea#325, #330): `MachinePrerequisites`, the
 * contract Settings › Machines › Execution and the New session menu read, answered by the
 * prerequisite fleet. Each machine is reached in its own scope: this computer through the
 * runtime's own scope, a paired or account machine through the scope it reported, resolved the
 * same way the harness pages resolve it. A machine that cannot be resolved is never replaced by
 * this computer; its calls fail with the reason.
 */
import {
  PREREQUISITE_MODE_REQUIREMENTS,
  prerequisiteModes,
  type HostPrerequisiteReport,
  type PrerequisiteId,
  type PrerequisiteStatus,
  type Scope,
} from '@adea-ai/types/dev-runtime'
import type { ExecutionMode } from '@adea-ai/types/execution-mode'
import { isFolderHostId } from '@adea-ai/types/machine-host'
import type {
  MachinePrerequisite,
  MachinePrerequisiteSnapshot,
  MachinePrerequisites,
  MachinePrerequisiteState,
} from '@adea-ai/types/machine-prerequisites'

import { resolveMachineHarnessTarget } from '../machines/machine-harnesses-controller'
import type { DevRuntimeService } from '../platform'
import { PrerequisiteClientError, runtimePrerequisitePort, type PrerequisitePort } from './client'
import type { PrerequisiteFleet } from './fleet'
import { PREREQUISITE_LABELS } from './model'

/**
 * The prerequisite port for one machine, by its stable host id. The machine's scope is resolved on
 * each call, so a machine that went offline or was revoked since is refused rather than reached
 * through a stale scope.
 */
export function machinePrerequisitePort(
  runtime: DevRuntimeService,
  machineId: string
): PrerequisitePort | undefined {
  if (!isFolderHostId(machineId)) return undefined
  let scope: Scope | undefined
  const inner = runtimePrerequisitePort({
    execute: (command) => runtime.execute(command),
    scope: () => scope,
  })
  const resolved =
    <A extends unknown[]>(call: (...args: A) => Promise<HostPrerequisiteReport>) =>
    async (...args: A): Promise<HostPrerequisiteReport> => {
      const target = await resolveMachineHarnessTarget(runtime, machineId)
      if (target.kind !== 'ready') throw new PrerequisiteClientError('unavailable', target.message)
      scope = target.scope
      return call(...args)
    }
  return {
    status: resolved(inner.status),
    install: resolved(inner.install),
    cancel: resolved(inner.cancel),
    defer: resolved(inner.defer),
  }
}

const modesWhere = (
  id: PrerequisiteId,
  kind: 'required' | 'recommended'
): readonly ExecutionMode[] =>
  prerequisiteModes.filter((mode) =>
    (PREREQUISITE_MODE_REQUIREMENTS[mode][kind] as readonly PrerequisiteId[]).includes(id)
  )

function stateOf(status: PrerequisiteStatus): MachinePrerequisiteState {
  if (status.job.state === 'running') return 'installing'
  if (status.state === 'missing' && status.reason === 'outdated') return 'outdated'
  if (status.state === 'action_required') return 'missing'
  return status.state
}

/** One machine's report as the execution modes read it. */
export function machinePrerequisiteSnapshot(
  machineId: string,
  report: HostPrerequisiteReport
): MachinePrerequisiteSnapshot {
  return {
    machineId,
    host: { platform: report.host.platform, arch: report.host.arch },
    observedAt: report.observedAt,
    items: report.prerequisites.map((status): MachinePrerequisite => {
      const recommended = modesWhere(status.id, 'recommended')
      return {
        id: status.id,
        label: PREREQUISITE_LABELS[status.id],
        requiredFor: modesWhere(status.id, 'required'),
        ...(recommended.length > 0 ? { recommendedFor: recommended } : {}),
        state: stateOf(status),
        ...(status.version ? { version: status.version } : {}),
        ...(status.message ? { detail: status.message } : {}),
        ...(status.job.state === 'running' && status.job.percent !== undefined
          ? { percent: status.job.percent }
          : {}),
        installable: status.install.available,
      }
    }),
  }
}

/** `MachinePrerequisites` over the fleet: every answer is the fleet's report for that machine. */
export function fleetMachinePrerequisites(fleet: PrerequisiteFleet): MachinePrerequisites {
  const snapshot = (machineId: string, report: HostPrerequisiteReport | undefined) => {
    const known = report ?? fleet.state(machineId).report
    if (!known) throw new Error(fleet.state(machineId).error ?? 'That machine did not answer.')
    return machinePrerequisiteSnapshot(machineId, known)
  }
  return {
    async read(machineId, options) {
      await fleet.refresh([machineId], options?.refresh ? { recheck: true } : {})
      return snapshot(machineId, undefined)
    },
    async install(machineId, prerequisiteId) {
      return snapshot(machineId, await fleet.install(machineId, prerequisiteId as PrerequisiteId))
    },
    async cancel(machineId, prerequisiteId) {
      return snapshot(machineId, await fleet.cancel(machineId, prerequisiteId as PrerequisiteId))
    },
  }
}
