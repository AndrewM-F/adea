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
