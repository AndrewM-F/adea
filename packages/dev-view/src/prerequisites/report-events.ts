// Every prerequisite report a client reads, heard by every surface that shows it, as
// ../gitbutler/state-events does for GitButler: Git installed from Settings › Machines › Execution
// reaches New session at once. Its own module so the eager sidebar can listen without the client.
import type { HostPrerequisiteReport, Scope } from '@adea-ai/types/dev-runtime'

type Listener = (scope: Scope, report: HostPrerequisiteReport) => void

const listeners = new Set<Listener>()

/** Hears each report any client reads from now on, with its machine's scope. Returns the unsubscribe. */
export function onPrerequisiteReport(listener: Listener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Tells every listener about a report a client just read. */
export function announcePrerequisiteReport(scope: Scope, report: HostPrerequisiteReport): void {
  for (const listener of listeners) listener(scope, report)
}
