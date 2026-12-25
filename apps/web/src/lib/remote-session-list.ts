// The Dev sessions of every machine as one list (adea#407), and a machine's line in Machines.
import type { RemoteDevMachine, RemoteDevSession, RemoteDevWorkspace } from './remote-dev'
import { seenAgo, type RemoteMachine } from './remote-machines'

export type SessionFilter = 'active' | 'needs' | 'all'

export type RemoteSessionRow = Readonly<{
  workspaceId: string
  machineId: string
  machineName: string
  session: RemoteDevSession
}>

const RUNNING: ReadonlySet<RemoteDevSession['lifecycle']> = new Set(['active', 'preparing'])

/** Whether something runs in the session or it waits on the person. */
export const isActiveSession = (session: RemoteDevSession) =>
  session.need !== undefined || session.working || RUNNING.has(session.lifecycle)

const rank = (session: RemoteDevSession) =>
  session.need ? 0 : session.working ? 1 : isActiveSession(session) ? 2 : 3

export function remoteSessionRows(
  workspaces: readonly Pick<RemoteDevWorkspace, 'workspaceId' | 'machines'>[]
): RemoteSessionRow[] {
  return workspaces
    .flatMap((workspace) =>
      workspace.machines.flatMap((machine) =>
        machine.sessions.map((session) => ({
          workspaceId: workspace.workspaceId,
          machineId: machine.machineId,
          machineName: machine.name,
          session,
        }))
      )
    )
    .toSorted(
      (left, right) =>
        rank(left.session) - rank(right.session) ||
        left.session.title.localeCompare(right.session.title)
    )
}

export function filterSessions(
  rows: readonly RemoteSessionRow[],
  filter: SessionFilter,
  query: string
): readonly RemoteSessionRow[] {
  const words = query.trim().toLowerCase()
  return rows.filter(
    (row) =>
      (filter === 'all' ||
        (filter === 'needs' ? row.session.need !== undefined : isActiveSession(row.session))) &&
      (!words ||
        [row.session.title, row.session.branch, row.session.app, row.machineName].some((text) =>
          text?.toLowerCase().includes(words)
        ))
  )
}

/** A machine's line: what is open on it when that is known, else what it is and when it was seen. */
export function machineSummary(
  machine: RemoteMachine,
  dev: RemoteDevMachine | undefined,
  agentName: (session: RemoteDevSession) => string | undefined
): string {
  const seen = machine.state === 'online' ? null : seenAgo(machine.lastSeenAt)
  const active = dev?.sessions.filter(isActiveSession) ?? []
  const agents = [...new Set(active.map(agentName).filter((name) => name !== undefined))]
  return (
    machine.state === 'online' && dev?.readAt !== undefined
      ? [
          `${active.length} active ${active.length === 1 ? 'session' : 'sessions'}`,
          agents.join(', '),
        ]
      : [
          machine.platform,
          machine.softwareVersion && `v${machine.softwareVersion}`,
          seen && `seen ${seen}`,
        ]
  )
    .filter(Boolean)
    .join(' · ')
}
