// Names the peers in this machine's account grants (Settings › Machines › Who can control this
// machine). A grant is first listed under its key's code ("Machine 7K2Q-…"), which tells the person
// nothing; once the keyring and the workspace's machine list are at hand, a machine's grant takes
// the name the person gave that machine, and a session's says whose it is. Only labels change.
import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { accountControlPeerId } from './account-control-gate'
import type { ControlGrantStore } from './control-grants'

/** The label a grant was first listed under, before anything named it. */
const CODE_LABEL = /^(?:Machine|Session) [0-9A-Z-]{4,64}$/

/** What a session grant reads as, by whose it is. */
export const OWN_SESSION_LABEL = 'Your browser or app session'
export const MEMBER_SESSION_LABEL = 'A member’s session'

/**
 * Names every live account grant of `workspaceId` still listed under a code. `deviceName` answers
 * the name of one of the workspace's machines by its device id. Answers how many it named.
 */
export async function nameControlGrants(
  input: Readonly<{
    store: ControlGrantStore
    workspaceId: string
    keyring: AuthorizedSenderKeyring
    /** The person this machine belongs to: their own sessions read as theirs. */
    principalId: string
    deviceName: (deviceId: string) => Promise<string | undefined>
  }>
): Promise<number> {
  const pending = input.store
    .list()
    .filter(
      (grant) =>
        grant.via === 'account' &&
        grant.workspaceId === input.workspaceId &&
        grant.revokedAt === undefined &&
        (CODE_LABEL.test(grant.peerLabel) || grant.peerKind === undefined)
    )
  // One pass over the keyring, then each pending grant is a map lookup; a workspace can list many
  // machines and sessions, and this runs on every membership round.
  const byPeerId = new Map<string, AuthorizedSenderKeyring['entries'][number]>()
  for (const entry of input.keyring.entries) {
    const peerId = accountControlPeerId(entry)
    if (!byPeerId.has(peerId)) byPeerId.set(peerId, entry)
  }
  let named = 0
  for (const grant of pending) {
    const entry = byPeerId.get(grant.peerId)
    if (!entry) continue
    const peerKind = entry.kind === 'device' ? ('machine' as const) : ('session' as const)
    let peerLabel = grant.peerLabel
    if (CODE_LABEL.test(grant.peerLabel)) {
      if (peerKind === 'machine') {
        const name =
          entry.deviceId === undefined
            ? undefined
            : await input.deviceName(entry.deviceId).catch(() => undefined)
        if (name?.trim()) peerLabel = name.trim()
      } else {
        peerLabel =
          entry.principalId === input.principalId ? OWN_SESSION_LABEL : MEMBER_SESSION_LABEL
      }
    }
    if (peerLabel === grant.peerLabel && grant.peerKind === peerKind) continue
    input.store.describe(grant.id, { peerLabel, peerKind })
    named += 1
  }
  return named
}
