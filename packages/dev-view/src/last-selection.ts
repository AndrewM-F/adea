// The project and session Dev view last showed, per workspace on this device, so a restart opens
// where the person left off instead of on the first session of the first project.
import type { DevSelectionInput } from './selection'

const KEY = 'adea.dev.last-selection.v1'
/** Workspaces remembered; the oldest go first. */
const WORKSPACES_MAX = 20

export type LastDevSelection = Readonly<{ projectId: string; sessionId?: string }>

function read(): Record<string, LastDevSelection> {
  try {
    const value: unknown = JSON.parse(globalThis.localStorage?.getItem(KEY) ?? '{}')
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, LastDevSelection>)
      : {}
  } catch {
    return {}
  }
}

export function rememberDevSelection(workspaceId: string, selection: LastDevSelection): void {
  const { [workspaceId]: previous, ...others } = read()
  if (previous?.projectId === selection.projectId && previous.sessionId === selection.sessionId)
    return
  const kept = Object.entries(others).slice(-(WORKSPACES_MAX - 1))
  try {
    globalThis.localStorage?.setItem(
      KEY,
      JSON.stringify(Object.fromEntries([...kept, [workspaceId, selection]]))
    )
  } catch {
    // Not remembered: the next start opens the first session, as before.
  }
}

/**
 * What was last shown here, as far as it is still there: a project that is gone names nothing, and
 * a session that is gone or archived leaves only its project, so nothing reads as a broken link.
 */
export function lastDevSelection(
  workspaceId: string,
  projects: DevSelectionInput['projects']
): LastDevSelection | undefined {
  const saved = read()[workspaceId]
  const project = projects.find((candidate) => candidate.id === saved?.projectId)
  if (!project) return undefined
  const session = project.sessions.find(
    (candidate) => candidate.id === saved?.sessionId && !candidate.archived
  )
  return { projectId: project.id, ...(session ? { sessionId: session.id } : {}) }
}
