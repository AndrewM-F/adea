import { createSignal } from 'solid-js'

/**
 * Whether a workspace's live event stream is delivering. `connecting` until the first
 * connection, `live` while connected, `reconnecting` after it dropped and before it is back, and
 * `stopped` once the server refused it, so nothing reconnects it by itself while the page is in use.
 * A workspace without a hosted stream (device-local) has no status at all.
 */
export type WorkspaceEventStreamStatus = 'connecting' | 'live' | 'reconnecting' | 'stopped'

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

const reconnects = new Map<string, () => void>()

/** The mounted stream's way to connect again; undefined once it is gone. */
export function setWorkspaceEventStreamReconnect(
  workspaceId: string,
  reconnect: (() => void) | undefined
): void {
  if (reconnect) reconnects.set(workspaceId, reconnect)
  else reconnects.delete(workspaceId)
}

/** Connects a workspace's stream again when it is not delivering; a live one is left alone. */
export function retryWorkspaceEventStream(workspaceId: string): void {
  if (statuses.get(workspaceId) !== 'live') reconnects.get(workspaceId)?.()
}
