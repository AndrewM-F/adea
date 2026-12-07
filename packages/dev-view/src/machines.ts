// Settings › Machines › SSH, for hosts outside the Dev view.
export { MachinesSettings } from './machines/machines-settings'
// Settings › Machines › Agents: the harnesses on one machine, by its stable host id (#332).
export { MachineHarnessesPanel } from './machines/machine-harnesses-panel'
export {
  createMachineHarnessesController,
  resolveMachineHarnessTarget,
  type MachineHarnessTarget,
  type MachineHarnessView,
  type MachineHarnessesController,
} from './machines/machine-harnesses-controller'
