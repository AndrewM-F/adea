// Settings › Machines › Your machines, and the info hint onboarding reuses (adea#331).
export {
  MachinesSettings,
  SshMachineAdeaSettings,
  SshMachineGrantsSettings,
  type MachinesSettingsParts,
} from './machines/machines-settings'
// Settings › Octy › Machines: Octy's access on each machine (adea#313).
export {
  OctyMachinesPane,
  OctyMachinesSettings,
  createOctyMachinesController,
  peerStatus as octyPeerStatus,
  sshRow as octySshRow,
} from './machines/octy-machines'
// Setting Adea up on an SSH machine over that connection, and managing it there.
export { AdeaSetupDialog } from './machines/adea-setup-dialog'
export { SshAdeaSection } from './machines/ssh-adea-section'
export {
  adeaSetupPlan,
  createAdeaSetup,
  RECOMMENDED_SETUP,
  type AdeaSetupChoice,
} from './machines/adea-setup'
// Settings › Machines › Harnesses: the harnesses on one machine, by its stable host id (#332).
export { MachineHarnessesPanel } from './machines/machine-harnesses-panel'
export {
  createMachineHarnessesController,
  resolveMachineHarnessTarget,
  type MachineHarnessTarget,
  type MachineHarnessView,
  type MachineHarnessesController,
} from './machines/machine-harnesses-controller'
export { InfoHint } from './machines/add-machine-picker'
export {
  buildMachineDirectory,
  findMachineEntry,
  type DirectoryEntry,
  type DirectoryRoute,
  type MachinePage,
} from './machines/machine-directory'
// Settings › Sync › Folders: folder pairs kept in step with directly paired machines (adea#317).
export { FolderSyncControls, FolderSyncPanel } from './machines/folder-sync-panel'
export {
  createFolderSyncClient,
  folderName,
  folderSyncIssueText,
  folderSyncStateLabel,
  type FolderSyncChoice,
  type FolderSyncClient,
} from './machines/folder-sync'
