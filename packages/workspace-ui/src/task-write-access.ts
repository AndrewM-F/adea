import type { ProjectSummary } from '@adea-ai/types'

type TaskProject = Pick<ProjectSummary, 'id' | 'tasksReadOnly'>

/**
 * The projects a person may put a task in when they cannot change tasks across the workspace;
 * undefined when they can, so any project (or none) will do.
 */
export function editableTaskProjects<P extends TaskProject>(
  workspaceReadOnly: boolean | undefined,
  projects: readonly P[]
): readonly P[] | undefined {
  return workspaceReadOnly ? projects.filter((project) => !project.tasksReadOnly) : undefined
}

export type TaskAddTarget =
  | Readonly<{ state: 'ready'; projectId?: string }>
  /** They edit some projects, and must say which one. */
  | Readonly<{ state: 'pick' }>
  | Readonly<{ state: 'none' }>

/** Where a new task goes, given the project the list is filtered to. */
export function taskAddTarget(
  workspaceReadOnly: boolean | undefined,
  projects: readonly TaskProject[],
  chosenId: string | undefined
): TaskAddTarget {
  const editable = editableTaskProjects(workspaceReadOnly, projects)
  if (!editable) return chosenId ? { state: 'ready', projectId: chosenId } : { state: 'ready' }
  if (!editable.length) return { state: 'none' }
  const target = chosenId
    ? editable.find((project) => project.id === chosenId)
    : editable.length === 1
      ? editable[0]
      : undefined
  return target ? { state: 'ready', projectId: target.id } : { state: 'pick' }
}
