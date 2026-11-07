import { createSignal } from 'solid-js'

/**
 * Whether a workspace's live event stream is delivering. `connecting` until the first
 * connection, `live` while connected, and `reconnecting` after it dropped and before it is back.
 * A workspace without a hosted stream (device-local) has no status at all.
 */
export type WorkspaceEventStreamStatus = 'connecting' | 'live' | 'reconnecting'

const [statuses, setStatuses] = createSignal<ReadonlyMap<string, WorkspaceEventStreamStatus>>(
  new Map()
)

/** Reactive: the status of the workspace's stream, or undefined while none is mounted for it. */
export function workspaceEventStreamStatus(
  workspaceId: string | undefined
): WorkspaceEventStreamStatus | undefined {
  return workspaceId ? statuses().get(workspaceId) : undefined
}

export function setWorkspaceEventStreamStatus(
  workspaceId: string,
  status: WorkspaceEventStreamStatus | undefined
): void {
  setStatuses((current) => {
    if (current.get(workspaceId) === status) return current
    const next = new Map(current)
    if (status) next.set(workspaceId, status)
    else next.delete(workspaceId)
    return next
  })
}
