// Links into one Dev session's sheet on the remote Dev page (adea#407), and the alerts that carry
// them. A link names a workspace, a machine and a session, never what the session holds; the page
// opens the sheet only for a session that machine listed to this browser, so a link grants nothing.

/** The page the links open. */
export const REMOTE_DEV_PATH = '/dev'

export type RemoteDevTarget = Readonly<{
  workspaceId: string
  machineId: string
  sessionId: string
}>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** An account machine's id on the page: `account:` and its runtime node id. */
const MACHINE = /^account:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** A session id as the Dev Runtime mints it: printable, no spaces, bounded. */
const SESSION = /^[\x21-\x7e]{1,256}$/

/** The link to a session's sheet, as a same-origin path. */
export function remoteDevSessionHref(target: RemoteDevTarget): string {
  const search = new URLSearchParams({
    workspace: target.workspaceId,
    machine: target.machineId,
    session: target.sessionId,
  })
  return `${REMOTE_DEV_PATH}?${search.toString()}`
}

/** The session a page's query names, or undefined for anything else, read strictly. */
export function parseRemoteDevTarget(search: string): RemoteDevTarget | undefined {
  const params = new URLSearchParams(search)
  const keys = [...params.keys()]
  if (keys.length !== 3 || new Set(keys).size !== 3) return undefined
  const workspaceId = params.get('workspace')
  const machineId = params.get('machine')
  const sessionId = params.get('session')
  if (!workspaceId || !UUID.test(workspaceId)) return undefined
  if (!machineId || !MACHINE.test(machineId)) return undefined
  if (!sessionId || !SESSION.test(sessionId)) return undefined
  return { workspaceId, machineId, sessionId }
}

/** What a session waits on, as the page's read says it. */
export type RemoteDevNeedRead = Readonly<{
  workspaceId: string
  machineId: string
  machineName: string
  sessionId: string
  title: string
  need?: string
}>

/** One alert: which session, and the words that may show on a locked screen. */
export type RemoteDevAlert = Readonly<{
  target: RemoteDevTarget
  /** Groups repeats of one session's alert. */
  tag: string
  title: string
  body: string
}>

const needKey = (read: RemoteDevNeedRead) =>
  `${read.workspaceId}\u0000${read.machineId}\u0000${read.sessionId}\u0000${read.need ?? ''}`

/**
 * The sessions that started waiting on the person since the last read. The first read only
 * remembers, so opening the page never alerts for what was already waiting. The words name the
 * session and the machine; what the agent asked stays in the sheet, behind the browser's session.
 */
export function remoteDevAlerts(
  previous: ReadonlySet<string> | undefined,
  reads: readonly RemoteDevNeedRead[]
): Readonly<{ seen: ReadonlySet<string>; alerts: readonly RemoteDevAlert[] }> {
  const waiting = reads.filter((read) => read.need !== undefined)
  const seen = new Set(waiting.map(needKey))
  if (!previous) return { seen, alerts: [] }
  const alerts = waiting
    .filter((read) => !previous.has(needKey(read)))
    .map((read) => ({
      target: {
        workspaceId: read.workspaceId,
        machineId: read.machineId,
        sessionId: read.sessionId,
      },
      tag: `adea-dev-${read.machineId}-${read.sessionId}`.slice(0, 200),
      title: 'ADEA',
      body: `${read.title} on ${read.machineName} needs you`,
    }))
  return { seen, alerts }
}
