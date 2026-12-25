// The person's machines on their Adea account, as Dev View's peer router reaches them (adea#315).
//
// A desktop window that drives the workspace's machines over the relay (machine-connection.ts)
// publishes its API client here per workspace. The peer router (apps/web desktop-peer-router.ts)
// reads it when it lists machines and when it sends a Dev request to one of them. The relay code
// loads on first use, so this module stays small.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { PeerDevAnswer } from '@adea-ai/types/peer-dev-answer'
import type { PeerDevRequest } from '@adea-ai/types/peer-dev'

import { createLazyModule } from './lazy-module'
import type { SelfRelaySessionService } from './platform'

/** One of the workspace's machines, as the relay sees it now. */
export type AccountPeerMachine = Readonly<{
  /** `account:` and the Adea runtime node id. */
  machineId: string
  name: string
  state: 'online' | 'offline'
  /** Adea Desktop or Adea Server and its version, when the machine said which. */
  install?: Readonly<{ kind: 'desktop' | 'server'; version: string }>
}>

export type AccountPeerLink = Readonly<{
  /** The machines this window could send Dev work to; empty while it may not command one. */
  machines(): Promise<readonly AccountPeerMachine[]>
  /** One Dev request to a listed machine, sealed to it through the relay. */
  send(machineId: string, request: PeerDevRequest): Promise<PeerDevAnswer>
}>

/** The prefix of an account machine's id in Dev View. */
export const ACCOUNT_PEER_PREFIX = 'account:'

const links = new Map<string, AccountPeerLink>()

/**
 * Publishes, or with null withdraws, the relay route of one workspace. In the desktop app, `service`
 * is told the window's own key before anything is sent, so this computer knows its window's commands
 * from another session's.
 */
export function publishAccountPeerLink(
  workspaceId: string,
  client: AgentHqApiClient | null,
  service?: SelfRelaySessionService
): void {
  if (!client) {
    links.delete(workspaceId)
    return
  }
  const { load: link } = createLazyModule<AccountPeerLink>(() =>
    import('./machine-relay').then(async ({ createAccountPeerLink, registerOwnSession }) => {
      if (service) await registerOwnSession({ client, workspaceId, service })
      return createAccountPeerLink({ client, workspaceId })
    })
  )
  links.set(workspaceId, {
    machines: async () => (await link()).machines(),
    send: async (machineId, request) => (await link()).send(machineId, request),
  })
}

/** The relay route of the workspace, while a window publishes one. */
export function accountPeerLink(workspaceId: string | undefined): AccountPeerLink | undefined {
  return workspaceId === undefined ? undefined : links.get(workspaceId)
}
