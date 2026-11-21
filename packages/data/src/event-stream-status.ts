import { createSignal } from 'solid-js'

/**
 * Whether a workspace's live event stream is delivering. `connecting` until the first
 * connection, `live` while connected, and `reconnecting` after it dropped and before it is back.
 * A workspace without a hosted stream (device-local) has no status at all.
 */
export type WorkspaceEventStreamStatus = 'connecting' | 'live' | 'reconnecting'

const statuses = new Map<string, WorkspaceEventStreamStatus>()
const [version, setVersion] = createSignal(0)

/** Reactive: the status of the workspace's stream, or undefined while none is mounted for it. */
export function workspaceEventStreamStatus(
  workspaceId: string | undefined
): WorkspaceEventStreamStatus | undefined {
  // The version is the reactive dependency; the map is the value current at the write.
  version()
  return workspaceId ? statuses.get(workspaceId) : undefined
}

export function setWorkspaceEventStreamStatus(
  workspaceId: string,
  status: WorkspaceEventStreamStatus | undefined
): void {
  if (statuses.get(workspaceId) === status) return
  if (status) statuses.set(workspaceId, status)
  else statuses.delete(workspaceId)
  setVersion((current) => current + 1)
}
