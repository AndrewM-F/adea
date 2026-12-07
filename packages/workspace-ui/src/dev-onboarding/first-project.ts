/*
 * How the setup's last stage opens the first project (adea#335). One small adapter, so a change to
 * how a project binds to a machine and folder changes this file only.
 *
 * A project is one machine and one folder (adea#326), added through Dev view's own add-project
 * flow. On This computer the person picks the folder and Dev view starts the project's first
 * session the way New session does, in the mode resolved session > project > machine (#325),
 * with its terminal ready; a machine without a harness opens a plain shell, so a shell-only start
 * needs no sign-in and no agent install. On an SSH machine the flow opens that machine's folder
 * step: the folder is approved there and the project is bound to it. Paired and account machines
 * open their own projects, so the setup does not offer them here.
 */
import {
  LOCAL_FOLDER_HOST_ID,
  parseFolderHostId,
  type FolderHostId,
} from '@adea-ai/types/machine-host'

export type FirstProjectAdapter = Readonly<{
  /** Whether a first project can be opened on that machine from the setup. */
  supports(machineId: FolderHostId): boolean
  /** Opens the add-project flow for that machine. */
  open(machineId: FolderHostId): void
}>

/** The SSH machine name Dev view's add-project flow takes for a host, or undefined for this one. */
function sshMachine(machineId: FolderHostId): string | undefined {
  const parsed = parseFolderHostId(machineId)
  return parsed?.kind === 'ssh' ? parsed.id : undefined
}

/** This computer and SSH machines take a first project from the setup. */
const supports = (machineId: FolderHostId) =>
  machineId === LOCAL_FOLDER_HOST_ID || sshMachine(machineId) !== undefined

/** The adapter over Dev view's add-project flow (`onAddProject(machine?)`). */
export function addProjectAdapter(
  context: Readonly<{ onAddProject: (machine?: string) => void }>
): FirstProjectAdapter {
  return {
    supports,
    open(machineId) {
      if (machineId === LOCAL_FOLDER_HOST_ID) context.onAddProject()
      else {
        const machine = sshMachine(machineId)
        if (machine !== undefined) context.onAddProject(machine)
      }
    },
  }
}
