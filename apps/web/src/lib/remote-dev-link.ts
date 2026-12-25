// Links to machines and their Dev sessions (adea#407, adea#429), and the alerts that carry them. A
// link names a workspace, a machine and a session, never what the session holds; the page shows a
// session only when that machine lists it to this browser, so a link grants nothing.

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

/** A machine's page, as a same-origin path. `machineId` is `account:` and its runtime node id. */
export function remoteMachineHref(workspaceId: string, machineId: string): string {
  return `/machines/${encodeURIComponent(workspaceId)}/${encodeURIComponent(machineId.replace(/^account:/, ''))}`
}

/** The link to one session's page, as a same-origin path. */
export function remoteDevSessionHref(target: RemoteDevTarget): string {
  return `${remoteMachineHref(target.workspaceId, target.machineId)}/${encodeURIComponent(target.sessionId)}`
}

/** The session a session page's path parameters name, read strictly. */
export function remoteDevTargetOf(params: {
  workspaceId: string
  deviceId: string
  sessionId: string
}): RemoteDevTarget | undefined {
  const machineId = `account:${params.deviceId}`
  if (!UUID.test(params.workspaceId) || !MACHINE.test(machineId)) return undefined
  if (!SESSION.test(params.sessionId)) return undefined
  return { workspaceId: params.workspaceId, machineId, sessionId: params.sessionId }
}

/**
 * The session an older link's query names (`/dev?workspace=…&machine=…&session=…`), or undefined for
 * anything else, read strictly. `/dev` sends it on to the session's page.
 */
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

/** A system notification shows two to four short lines: a longer title would push out the rest. */
const ALERT_TITLE_LENGTH = 60
const alertTitle = (title: string) => {
  const letters = [...title]
  return letters.length > ALERT_TITLE_LENGTH
    ? `${letters
        .slice(0, ALERT_TITLE_LENGTH - 1)
        .join('')
        .trimEnd()}…`
    : title
}

const needKey = (read: RemoteDevNeedRead) =>
  `${read.workspaceId}\u0000${read.machineId}\u0000${read.sessionId}\u0000${read.need ?? ''}`

/**
 * The sessions that started waiting on the person since the last read. The first read only
 * remembers, so opening the page never alerts for what was already waiting. The words name the
 * session and the machine; what the agent asked stays on the page, behind the browser's session.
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
      body: `${alertTitle(read.title)} on ${read.machineName} needs you`,
    }))
  return { seen, alerts }
}
