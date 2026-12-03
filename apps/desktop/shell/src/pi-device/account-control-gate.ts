// The control gate (control-gate.ts) for a machine paired through the account relay: the machine
// being controlled checks each command it is sent against its own grant store before the Pi host
// sees it, so the person can narrow or revoke, on this machine, what another device may do here.
//
// A manager device approving a key into the keyring lets the key reach the workspace; whether it
// may control this machine is this machine's person's call. The first command a listed key with no
// grant here sends asks that person, naming the device and the access it would get; until they
// answer, its commands are refused as pending (`CONTROL_GRANT_PENDING`). Approved, the key is
// granted the access the keyring gives it (`via: account`); denied, a revoked grant records the
// answer, so it is not asked again. A prompt left unanswered is not raised again for that key for
// ten minutes (`ASK_AGAIN_AFTER_MS`), so a listed key cannot keep a prompt on screen. Only a command the key really signed asks: the envelope's
// signature is checked against the keyring first, so Adea cannot raise a prompt, let alone a grant,
// in another key's name. Grants are kept by key (`key:<senderKeyId>`), never by a device id a
// header names. Keys approved before this machine first ran a gate are carried in once (`carryIn`),
// as the direct listener does; later keys are asked about.
import {
  verifyAuthenticatedRelayCommandSender,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  createControlGate,
  envelopeSender,
  grantForEntry,
  type ControlRefusal,
} from './control-gate'
import type { ControlGrantStore } from './control-grants'
import type { RelayApprovalDecision } from './relay-keyring'

type KeyringEntry = AuthorizedSenderKeyring['entries'][number]

export type AccountControlGate = (envelope: string) => Promise<ControlRefusal | undefined>

/** The peer id an account grant is kept under: the key that signs, whatever device it names. */
export function accountControlPeerId(entry: Pick<KeyringEntry, 'senderKeyId'>): string {
  return `key:${entry.senderKeyId}`
}

/** How long a key whose prompt went unanswered waits before it may raise another. */
export const ASK_AGAIN_AFTER_MS = 10 * 60_000

export function createAccountControlGate(
  input: Readonly<{
    store: ControlGrantStore
    /** The Control Plane workspace the relay serves. */
    workspaceId: string
    /** This machine's device id: the target every command to it names. */
    deviceId: string
    /** The newest keyring this machine verified; undefined before it has one. */
    keyring: () => Promise<AuthorizedSenderKeyring | undefined>
    /** This machine's own keys, which are never gated. */
    own: () => Promise<ReadonlySet<string>>
    /**
     * Asks this machine's person whether the key may control it. Absent, a key with no grant here
     * is refused.
     */
    ask?: (entry: KeyringEntry) => Promise<RelayApprovalDecision>
    now?: () => Date
  }>
): AccountControlGate {
  const firstSeen = new Map<string, KeyringEntry>()
  const asking = new Set<string>()
  // Keys whose prompt went unanswered, until when they are not asked about again; and keys denied
  // here, never asked again even if the revoked grant could not be written.
  const quiet = new Map<string, number>()
  const denied = new Set<string>()
  const clock = () => (input.now?.() ?? new Date()).getTime()
  const gate = createControlGate({
    store: input.store,
    workspaceId: input.workspaceId,
    via: 'account',
    peerId: accountControlPeerId,
    keyring: async () => {
      const keyring = await input.keyring()
      if (!keyring) throw new Error('PI_RELAY_KEYRING_UNAVAILABLE')
      return keyring
    },
    own: input.own,
    onUngranted: (entry) => firstSeen.set(entry.senderKeyId, entry),
  })
  const answer = async (entry: KeyringEntry, decision: RelayApprovalDecision) => {
    // No answer in time: the key is not asked about again for a while.
    if (decision === false) {
      quiet.set(entry.senderKeyId, clock() + ASK_AGAIN_AFTER_MS)
      return
    }
    if (decision === 'denied') denied.add(entry.senderKeyId)
    const grant = input.store.grant(
      await grantForEntry(entry, {
        workspaceId: input.workspaceId,
        via: 'account',
        peerId: accountControlPeerId,
      })
    )
    if (decision === 'denied') input.store.revoke(grant.id)
  }
  return async (envelope) => {
    // Without a verified keyring here yet, the host's own keyring check is the only one.
    const keyring = await input.keyring().catch(() => undefined)
    if (!keyring) return undefined
    const refusal = await gate(envelope)
    if (refusal?.code !== 'CONTROL_GRANT_REQUIRED') return refusal
    const sender = envelopeSender(envelope)?.senderKeyId
    const entry = sender === undefined ? undefined : firstSeen.get(sender)
    if (sender !== undefined) firstSeen.delete(sender)
    if (!entry || !input.ask) return refusal
    if (denied.has(entry.senderKeyId)) return { status: 403, code: 'CONTROL_GRANT_REVOKED' }
    const until = quiet.get(entry.senderKeyId)
    if (until !== undefined) {
      if (clock() < until) return refusal
      quiet.delete(entry.senderKeyId)
    }
    try {
      const signer = await verifyAuthenticatedRelayCommandSender({
        envelope: JSON.parse(envelope) as unknown,
        keyring,
        workspaceId: input.workspaceId,
        deviceId: input.deviceId,
        ...(input.now ? { now: input.now() } : {}),
      })
      if (signer.senderKeyId !== entry.senderKeyId) return refusal
    } catch {
      return refusal
    }
    if (!asking.has(entry.senderKeyId)) {
      asking.add(entry.senderKeyId)
      void input
        .ask(entry)
        .then((decision) => answer(entry, decision))
        // A prompt that failed is treated like one left unanswered.
        .catch(() => quiet.set(entry.senderKeyId, clock() + ASK_AGAIN_AFTER_MS))
        .finally(() => asking.delete(entry.senderKeyId))
    }
    return { status: 403, code: 'CONTROL_GRANT_PENDING' }
  }
}
