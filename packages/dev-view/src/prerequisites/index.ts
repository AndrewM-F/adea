/*
 * Per-machine execution prerequisites (#330): `@adea-ai/dev-view/prerequisites`. The client talks
 * to one machine, the fleet keeps every machine's report keyed by its stable id, the model turns a
 * report into rows and the bulk apply plan, and the list draws the rows.
 */
export { PrerequisiteClientError, runtimePrerequisitePort, type PrerequisitePort } from './client'
export {
  createPrerequisiteFleet,
  type ApplyOutcome,
  type MachinePrerequisiteState,
  type PrerequisiteFleet,
} from './fleet'
export {
  PREREQUISITE_LABELS,
  modeReadiness,
  planPrerequisiteApply,
  prerequisiteActions,
  prerequisiteRows,
  type MachineApplyPlan,
  type PrerequisiteAction,
  type PrerequisiteRow,
  type PrerequisiteTone,
} from './model'
export {
  MachinePrerequisiteList,
  PREREQUISITE_ACTION_LABELS,
  PrerequisiteList,
  type PrerequisiteListProps,
} from './prerequisite-list'
export {
  fleetMachinePrerequisites,
  machinePrerequisitePort,
  machinePrerequisiteSnapshot,
} from './machine-prerequisites'
export { withPrerequisites } from '../machines/machine-execution'
