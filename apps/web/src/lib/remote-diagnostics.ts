// What a person can send when something is wrong (adea#429, adea#430): states, versions and counts.
// Never a name, an address, a path, a key, a token or anything a session holds, so it is safe to
// paste into a public issue.
import type { RemoteDevMachine } from './remote-dev'
import type { RemoteMachine } from './remote-machines'

const lines = (facts: Readonly<Record<string, string | number | boolean | undefined>>) =>
  Object.entries(facts)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')

/** One machine's state as this browser sees it. */
export function machineDiagnostics(
  machine: Pick<RemoteMachine, 'platform' | 'softwareVersion' | 'state' | 'lastSeenAt'>,
  dev: RemoteDevMachine | undefined,
  access: string | undefined
): string {
  return lines({
    Machine: machine.state,
    Platform: machine.platform,
    'ADEA there': machine.softwareVersion,
    'Last seen': machine.lastSeenAt ?? undefined,
    'This browser': access,
    Access: dev?.access,
    Answers: dev ? dev.state === 'online' && !dev.unavailable : undefined,
    Worktrees: dev?.modes?.worktree,
    Sandboxes: dev?.modes?.sandbox,
    Sessions: dev?.sessions.length,
    'Last read': dev?.readAt === undefined ? undefined : new Date(dev.readAt).toISOString(),
  })
}

export type AppFacts = Readonly<{
  version: string
  serverVersion?: string
  shell?: string
  standalone: boolean
  online: boolean
  userAgent: string
  language: string
  viewport: string
  notifications: string
  machines?: Readonly<{ online: number; total: number }>
}>

/** This app and browser. */
export function appDiagnostics(facts: AppFacts): string {
  return lines({
    Octy: facts.version,
    Server: facts.serverVersion,
    App: facts.shell ?? 'browser',
    Installed: facts.standalone,
    Online: facts.online,
    Browser: facts.userAgent,
    Language: facts.language,
    Window: facts.viewport,
    Notifications: facts.notifications,
    Machines: facts.machines && `${facts.machines.online} online of ${facts.machines.total}`,
  })
}
