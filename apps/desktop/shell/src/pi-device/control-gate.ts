// The controlled machine's own check of each command it is sent: the sender needs a live grant
// with full access in this machine's grant store (control-grants.ts), on top of the keyring the Pi
// host verifies. It reads only the envelope's public header (who signed it, which way it goes),
// never its sealed payload, and it can only refuse: an envelope it lets through still has to
// verify at the host, whose signature check is what proves the sender.
//
// A refusal never reaches the host. `view` access refuses every command (the keyring's content
// scope already makes the host refuse them; the gate also covers a grant narrowed or revoked here
// after the keyring was signed). A store that cannot be read refuses everything but this machine's
// own keys.
import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { piRelayKeyFingerprint } from '../../../../../packages/types/src/pi-device-relay'

import {
  controlAccessFromScope,
  ControlGrantStoreError,
  type ControlGrantInput,
  type ControlGrantStore,
  type ControlVia,
} from './control-grants'

type KeyringEntry = AuthorizedSenderKeyring['entries'][number]

/** Why the gate refused an envelope, as the listener answers it. */
export type ControlRefusal = Readonly<{
  status: 403 | 503
  code:
    | 'CONTROL_GRANT_REQUIRED'
    | 'CONTROL_GRANT_PENDING'
    | 'CONTROL_GRANT_REVOKED'
    | 'CONTROL_GRANT_VIEW_ONLY'
    | 'CONTROL_GRANTS_UNAVAILABLE'
}>

/** The signer and direction of an envelope, from its header; undefined when it has none. */
export function envelopeSender(
  text: string
): Readonly<{ senderKeyId: string; direction: string }> | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  const header = value as { senderKeyId?: unknown; direction?: unknown } | null
  return typeof header?.senderKeyId === 'string' && typeof header.direction === 'string'
    ? { senderKeyId: header.senderKeyId, direction: header.direction }
    : undefined
}

/** How a gate names the peer a keyring entry is granted under. */
export type ControlPeerId = (
  entry: Pick<KeyringEntry, 'kind' | 'deviceId' | 'senderKeyId'>
) => string

/** The peer id a keyring entry is granted under by the direct listener: its device, else its key. */
export function controlPeerId(entry: Pick<KeyringEntry, 'kind' | 'deviceId' | 'senderKeyId'>) {
  return entry.kind === 'device' && entry.deviceId
    ? `device:${entry.deviceId}`
    : `key:${entry.senderKeyId}`
}

/** A grant for a keyring entry as it stands, for the first run's carry-over. */
export async function grantForEntry(
  entry: KeyringEntry,
  input: Readonly<{ workspaceId: string; via: ControlVia; label?: string; peerId?: ControlPeerId }>
): Promise<ControlGrantInput> {
  const code = await piRelayKeyFingerprint(entry.signingPublicKey)
  return {
    peerId: (input.peerId ?? controlPeerId)(entry),
    peerLabel: input.label ?? (entry.kind === 'device' ? `Machine ${code}` : `Session ${code}`),
    peerCode: code,
    peerKind: entry.kind === 'device' ? 'machine' : 'session',
    workspaceId: input.workspaceId,
    access: controlAccessFromScope(entry.scope),
    direction: 'it-controls-this',
    via: input.via,
  }
}

export type ControlGate = (envelope: string) => Promise<ControlRefusal | undefined>

export type ControlGateWithCarryIn = ControlGate &
  Readonly<{
    /** Carries the keyring's existing peers in as grants, once per scope (also run on first check). */
    carryIn(): Promise<void>
  }>

/**
 * The gate for one keyring. `own` names this machine's own keys, which are never gated. On the first
 * check for a scope, every live peer the keyring already listed before this machine first ran a
 * gate is carried in as a grant, so a machine that worked before grants keeps working. A key
 * approved after that never is: it needs a grant made here (the ask, or direct pairing's approval).
 */
export function createControlGate(
  input: Readonly<{
    store: ControlGrantStore
    workspaceId: string
    via: ControlVia
    keyring: () => Promise<AuthorizedSenderKeyring>
    own: () => Promise<ReadonlySet<string>>
    /** A command from a listed peer with no grant at all; the caller may ask its person. */
    onUngranted?: (entry: KeyringEntry) => void
    /** The peer id grants are kept under; `controlPeerId` unless given. */
    peerId?: ControlPeerId
  }>
): ControlGateWithCarryIn {
  const scope = `${input.via}:${input.workspaceId}`
  const peerId = input.peerId ?? controlPeerId
  // Recorded as soon as a gate exists, not at its first check, so a key approved in between is
  // not carried in. A store that cannot be written now is tried again by the first check.
  const installed = () => input.store.installedAt()
  try {
    installed()
  } catch (error) {
    if (!(error instanceof ControlGrantStoreError)) throw error
  }
  const carryIn = async (keyring: AuthorizedSenderKeyring) => {
    if (input.store.migrated(scope)) return
    const before = installed()
    const own = await input.own()
    const self = keyring.entries.find((entry) => own.has(entry.senderKeyId))
    // A key that may not command this machine (adea#503) gets no grant that would let it through,
    // unasked, if that limit were lifted later.
    const barred = (entry: KeyringEntry) =>
      (self?.scope === 'own' || entry.scope === 'own') && entry.principalId !== self?.principalId
    const peers: ControlGrantInput[] = []
    for (const entry of keyring.entries)
      if (
        !own.has(entry.senderKeyId) &&
        !barred(entry) &&
        entry.revokedAt === undefined &&
        Date.parse(entry.approvedAt) < before
      )
        peers.push(
          await grantForEntry(entry, { workspaceId: input.workspaceId, via: input.via, peerId })
        )
    input.store.migrate(scope, peers)
  }
  const check: ControlGate = async (envelope) => {
    const sender = envelopeSender(envelope)
    // Not a command (or not an envelope at all): the host refuses what it cannot verify.
    if (!sender || sender.direction !== 'command') return undefined
    const [keyring, own] = await Promise.all([input.keyring(), input.own()])
    if (own.has(sender.senderKeyId)) return undefined
    const entry = keyring.entries.find((candidate) => candidate.senderKeyId === sender.senderKeyId)
    // A key the keyring does not list, or lists as revoked, is the host's to refuse: its answer is
    // what tells the client it was revoked.
    if (!entry || entry.revokedAt !== undefined) return undefined
    try {
      await carryIn(keyring)
      const grant = input.store.find(peerId(entry), input.workspaceId)
      if (!grant) {
        input.onUngranted?.(entry)
        return { status: 403, code: 'CONTROL_GRANT_REQUIRED' }
      }
      if (grant.revokedAt !== undefined) return { status: 403, code: 'CONTROL_GRANT_REVOKED' }
      if (grant.access !== 'full') return { status: 403, code: 'CONTROL_GRANT_VIEW_ONLY' }
      return undefined
    } catch (error) {
      if (error instanceof ControlGrantStoreError)
        return { status: 503, code: 'CONTROL_GRANTS_UNAVAILABLE' }
      throw error
    }
  }
  return Object.assign(check, {
    carryIn: async () => carryIn(await input.keyring()),
  })
}
