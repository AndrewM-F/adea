export type UnlistedTask = Readonly<{ id: string; read: boolean }>

/**
 * Whether the task a person asked for must be read by itself: the workspace's list is bounded, and
 * a link or a search result can name an older one. The answer holds for as long as that task is
 * asked for: one that was listed and then left the list was archived, and one that was not stays
 * read when a write puts it in the list until the next refetch.
 */
export function nextUnlistedTask(
  previous: UnlistedTask | undefined,
  id: string | undefined,
  tasks: readonly Readonly<{ id: string }>[] | undefined
): UnlistedTask | undefined {
  if (!id || !tasks) return undefined
  if (previous?.id === id) return previous
  return { id, read: !tasks.some((task) => task.id === id) }
}

/** Whether reading a task by itself was refused, rather than failing on the way. */
export function taskUnreadable(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status
  return status === 400 || status === 403 || status === 404
}

/** Why a link's task cannot open, in words, or undefined while it still may. */
export function unlistedTaskFailure(
  read: Readonly<{ error?: unknown; isError: boolean; lifecycleState?: string }>
): string | undefined {
  const gone = 'This task is no longer available'
  if (!read.isError) return read.lifecycleState === 'archived' ? gone : undefined
  return taskUnreadable(read.error) ? gone : 'This task could not be opened. Try again.'
}
