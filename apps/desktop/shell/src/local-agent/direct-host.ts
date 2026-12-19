// Runs this machine's agent turns on a machine paired directly with `adea serve --listen`
// (pi-device/direct-machines.ts), the person's choice in Settings › Machines. The conversation
// stays in this machine's store; only the turn runs there. Prompts are opened here and sealed again
// under that machine's content key, from the wraps it made for this session, and its answers come
// back the same way (service.ts `relayIntent` and `publishSealed`).
import type { DirectMachines } from '../pi-device/direct-machines'
import type { DirectLeadHost } from './service'
import type { LocalHostSession } from './host-session'

class DirectHostError extends Error {
  constructor(readonly code: 'DIRECT_HOST_NOT_LISTED' | 'DIRECT_HOST_UNAVAILABLE') {
    super(code)
    this.name = 'DirectHostError'
  }
}

/** The chosen machine as the host a turn runs on. */
export async function openDirectHostSession(
  direct: Pick<DirectMachines, 'session'>,
  id: string
): Promise<LocalHostSession> {
  const session = await direct.session(id)
  const keyring = await session.keyring()
  // The machine lists this session under its own person; turns run as that person there.
  const own = keyring.entries.find(
    (entry) => entry.senderKeyId === session.senderKeyId && entry.revokedAt === undefined
  )
  if (!own) throw new DirectHostError('DIRECT_HOST_NOT_LISTED')
  return {
    workspaceId: keyring.workspaceId,
    principalId: own.principalId,
    deviceId: session.deviceId,
    keyring,
    call: session.call,
    lead: session.lead,
    // The session is the owner's own key there, so it also decides approvals.
    approvals: session.lead,
    content: session.content,
  }
}

/** The direct host the local agent asks for, over the store of paired machines. */
export function directLeadHost(
  direct: Pick<DirectMachines, 'chosen' | 'session' | 'usable' | 'list'>
): DirectLeadHost {
  return {
    chosen: () => direct.chosen(),
    // The machines an agent's profile can name, by the name the person gave each one.
    machines: () =>
      direct.list().map((machine) => ({
        id: machine.id,
        name: machine.name,
        usable: direct.usable(machine.id),
      })),
    // A turn bound to a machine that revoked us or was removed fails; it never moves elsewhere.
    open: async (id) => {
      if (!direct.usable(id)) throw new DirectHostError('DIRECT_HOST_UNAVAILABLE')
      return openDirectHostSession(direct, id)
    },
  }
}
