// Dev work asked of this machine by a machine it paired directly (adea#315), on the listener's
// PEER_DEV_PATH (packages/types/src/peer-dev.ts). The request is a sealed, signed `device_request`
// envelope, the same one a relay session sends; it is opened here with the protocol's own helpers
// (`openAuthenticatedRelayCommand`, `sealAuthenticatedRelayResult`), never with code of our own.
//
// Order: the signature and the keyring first (an unknown or revoked key learns nothing more), then
// this machine's grant for the sender: no grant or a revoked one refuses everything, a `view` grant
// refuses every `operate` request. Only then does the request reach this machine's Dev Runtime
// (`host`), which runs it in its own scope. The answer goes back sealed to the sender's return key
// and signed by this machine's device key, so the sender knows which machine answered.
//
// A request Octy sends (PEER_DEV_OCTY_RELAY_SCHEMA_VERSION) is sealed by the machine that runs
// Octy and carries Octy's own assertion; Octy's grant here decides it (octy-gate.ts), so the
// sending machine's grant is never read for it.
//
// The protocol's helper refuses content-only (`view`) senders outright, which is right for the Pi
// host's commands. Here the grant decides per operation, so the helper is handed the keyring with
// that one coarse rule lifted for the sender; the keyring itself, its signature check and its
// revocations are unchanged.
import {
  AuthenticatedRelayError,
  InMemoryRelayReplayStore,
  openAuthenticatedRelayCommand,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayResult,
  type AuthorizedSenderKeyring,
  type RelayReplayStore,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_IN_FLIGHT_PER_PEER,
  PEER_DEV_MAX_ENVELOPE,
  PEER_DEV_REQUEST_PATH,
  directPeerUsesHarnessTimeout,
  isPeerDevRead,
  parsePeerDevRequest,
  peerAccessAllows,
  peerDevTier,
  type PeerAccess,
  type PeerDevRequest,
} from '../../../../../packages/types/src/peer-dev'
import { controlPeerId } from './control-gate'
import { ControlGrantStoreError, type ControlGrantStore } from './control-grants'
import type { OctyGate } from './octy-gate'
import { PersistentReplayFullError } from './persistent-replay'

/** Who asked, as this machine's grant names them; handed to the Dev Runtime for its audit log. */
export type PeerDevCaller = Readonly<{
  /** The grant's peer id (`key:<senderKeyId>`). */
  peerId: string
  peerLabel: string
  peerCode?: string
  access: PeerAccess
  /** The key is one of this machine's own person, not of another member of the workspace. */
  own?: true
}>

/** Runs one admitted request in this machine's Dev Runtime. */
export type PeerDevHost = (
  request: PeerDevRequest,
  caller: PeerDevCaller
) => Promise<Readonly<{ status: number; body: unknown }>>

export type DirectDevAnswer = Readonly<{ status: number; body: unknown }>

/** How long a sealed answer stays valid. */
const RESULT_LIFETIME_MS = 60_000

const refused = (status: number, code: string): DirectDevAnswer => ({ status, body: { code } })

const RELAY_STATUS: Partial<Record<string, number>> = {
  RELAY_SENDER_OTHER_MACHINE: 403,
  RELAY_SENDER_REVOKED: 403,
  RELAY_SENDER_UNAUTHENTICATED: 403,
  RELAY_SIGNATURE_INVALID: 403,
  RELAY_TARGET_MISMATCH: 403,
  RELAY_ENVELOPE_REPLAYED: 409,
  RELAY_ENVELOPE_TOO_LARGE: 413,
}

/** The keyring with the content-only rule lifted for one sender: the grant decides instead. */
function forGrantCheck(keyring: AuthorizedSenderKeyring, senderKeyId: string) {
  return {
    ...keyring,
    entries: keyring.entries.map((entry) => {
      if (entry.senderKeyId !== senderKeyId || entry.scope !== 'content') return entry
      const { scope: _scope, ...rest } = entry
      return rest
    }),
  } as AuthorizedSenderKeyring
}

export type DirectDevHandler = (
  envelope: string,
  extendHarnessDeadline?: () => void
) => Promise<DirectDevAnswer>

/**
 * The handler for one machine's direct keyring. Every input is read when a request arrives, so a
 * grant revoked a moment ago refuses the very next request.
 */
export function createDirectDevHandler(
  input: Readonly<{
    keyring: () => Promise<AuthorizedSenderKeyring>
    workspaceId: string
    /** This machine's device id, which every envelope must target. */
    deviceId: string
    /** This machine's principal, as its own keyring entry names it. */
    principalId: string
    relaySecrets: Readonly<{ signingSeed: string; encryptionPrivateKey: string }>
    grants: ControlGrantStore
    host: PeerDevHost
    /**
     * Where opened envelopes are remembered. Serve passes one kept on disk, so a restart does not
     * forget what already ran (round-2 N3).
     */
    replay?: RelayReplayStore
    /** When serve started: an envelope issued before it is refused, whatever the store holds. */
    startedAt?: Date
    /**
     * The peer id the sender's grant is kept under: `controlPeerId` for a direct pairing; the
     * account relay keeps grants by key (account-control-gate.ts `accountControlPeerId`).
     */
    peerId?: (sender: Parameters<typeof controlPeerId>[0]) => string
    /**
     * The `payloadSchemaVersion` a request must carry; any when left out. The account relay hands
     * only PEER_DEV_RELAY_SCHEMA_VERSION envelopes here and checks it again once opened.
     */
    payloadSchemaVersion?: number
    /**
     * Octy's requests (adea#313): an envelope naming this `payloadSchemaVersion` carries Octy's
     * assertion, and Octy's grant here decides it (octy-gate.ts), never the sending machine's.
     */
    octy?: Readonly<{ payloadSchemaVersion: number; gate: OctyGate }>
    now?: () => Date
  }>
): DirectDevHandler {
  const replay = input.replay ?? new InMemoryRelayReplayStore()
  const now = input.now ?? (() => new Date())
  const startedAt = (input.startedAt ?? now()).getTime()
  // Requests each sender has open here (round-2 N4): one machine cannot hold every slot, from
  // however many addresses it sends.
  const inFlight = new Map<string, number>()
  const keys = Promise.all([
    relayEncryptionKeyPairFromPrivateKey(input.relaySecrets.encryptionPrivateKey),
    relaySigningKeyPairFromSeed('device', input.relaySecrets.signingSeed),
  ])
  keys.catch(() => undefined)

  return async (text, extendHarnessDeadline) => {
    if (text.length > PEER_DEV_MAX_ENVELOPE) return refused(413, 'PEER_DEV_TOO_LARGE')
    let envelope: unknown
    try {
      envelope = JSON.parse(text)
    } catch {
      return refused(400, 'RELAY_ENVELOPE_INVALID')
    }
    const senderKeyId = (envelope as { senderKeyId?: unknown } | null)?.senderKeyId
    if (typeof senderKeyId !== 'string') return refused(400, 'RELAY_ENVELOPE_INVALID')
    const [encryption, signing] = await keys
    let keyring: AuthorizedSenderKeyring
    try {
      keyring = await input.keyring()
    } catch {
      return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
    }
    let opened: Awaited<ReturnType<typeof openAuthenticatedRelayCommand>>
    try {
      opened = await openAuthenticatedRelayCommand({
        envelope,
        recipient: encryption,
        deviceId: input.deviceId,
        deviceSigningKeyId: signing.keyId,
        workspaceId: input.workspaceId,
        keyring: forGrantCheck(keyring, senderKeyId),
        replay,
        now: now(),
      })
    } catch (error) {
      if (error instanceof PersistentReplayFullError) return refused(503, 'RELAY_DEVICE_BUSY')
      if (!(error instanceof AuthenticatedRelayError)) return refused(400, 'RELAY_ENVELOPE_INVALID')
      return refused(RELAY_STATUS[error.code] ?? 400, error.code)
    }
    // A replayed envelope was already answered once; it is never run twice.
    if (opened.delivery !== 'first') return refused(409, 'RELAY_ENVELOPE_REPLAYED')
    // Sealed before serve started: it may have run before a restart, so it never runs (N3).
    const issuedAt = Date.parse(opened.header.issuedAt)
    if (!(issuedAt >= startedAt)) return refused(409, 'RELAY_ENVELOPE_REPLAYED')
    // A Dev request lives two minutes at most, so a recorded one is useful for no longer.
    if (!(Date.parse(opened.header.expiresAt) - issuedAt <= PEER_DEV_COMMAND_LIFETIME_MS))
      return refused(400, 'PEER_DEV_LIFETIME')
    const fromOcty = opened.header.payloadSchemaVersion === input.octy?.payloadSchemaVersion
    if (
      opened.header.payloadType !== 'device_request' ||
      (!fromOcty &&
        input.payloadSchemaVersion !== undefined &&
        opened.header.payloadSchemaVersion !== input.payloadSchemaVersion)
    )
      return refused(400, 'PEER_DEV_INVALID')

    let request: PeerDevRequest | undefined
    let sealed: { body?: unknown; octy?: unknown; octyAsked?: unknown } | null = null
    try {
      const value = JSON.parse(new TextDecoder().decode(opened.plaintext)) as {
        method?: unknown
        path?: unknown
        body?: unknown
        octy?: unknown
        octyAsked?: unknown
      } | null
      if (value?.method === 'POST' && value.path === PEER_DEV_REQUEST_PATH) {
        request = parsePeerDevRequest(value.body)
        sealed = value
      }
    } catch {
      request = undefined
    }
    if (!request || !sealed) return refused(400, 'PEER_DEV_INVALID')

    // Octy is a controller of its own: its grant here decides, never the sending machine's.
    let peerId: string
    let caller: PeerDevCaller
    if (fromOcty && input.octy) {
      const admission = await input.octy.gate({
        assertion: sealed.octy,
        asked: sealed.octyAsked,
        commandId: opened.header.commandId,
        request: sealed.body,
        tier: peerDevTier(request.operation)!,
        operation: request.operation,
        sender: opened.sender,
      })
      if (admission.refusal) return refused(admission.refusal.status, admission.refusal.code)
      caller = admission.caller
      peerId = caller.peerId
    } else
      try {
        // This machine's own keys hold no grant, so they are refused like any key without one.
        peerId = (input.peerId ?? controlPeerId)(opened.sender)
        const grant = input.grants.find(peerId, input.workspaceId)
        if (!grant) return refused(403, 'CONTROL_GRANT_REQUIRED')
        if (grant.revokedAt !== undefined) return refused(403, 'CONTROL_GRANT_REVOKED')
        // The narrower of the grant and the keyring entry: pairing can only narrow access.
        const access: PeerAccess =
          grant.access === 'full' && opened.sender.scope !== 'content' ? 'full' : 'view'
        if (!peerAccessAllows(access, peerDevTier(request.operation)!))
          return refused(403, 'CONTROL_GRANT_VIEW_ONLY')
        caller = {
          peerId,
          peerLabel: grant.peerLabel,
          ...(grant.peerCode ? { peerCode: grant.peerCode } : {}),
          access,
          ...(opened.sender.principalId === input.principalId ? { own: true } : {}),
        }
      } catch (error) {
        if (error instanceof ControlGrantStoreError)
          return refused(503, 'CONTROL_GRANTS_UNAVAILABLE')
        throw error
      }

    const held = inFlight.get(peerId) ?? 0
    if (held >= PEER_DEV_IN_FLIGHT_PER_PEER) return refused(429, 'RATE_LIMITED')
    inFlight.set(peerId, held + 1)
    // Once the host has a change, a failure here says nothing about whether it ran.
    const lost = (code: string): DirectDevAnswer =>
      isPeerDevRead(request.operation)
        ? refused(503, code)
        : {
            status: 502,
            body: {
              code: 'RELAY_OUTCOME_UNKNOWN',
              message: 'It may have run: check the session on that machine first.',
            },
          }
    let answer: DirectDevAnswer
    try {
      if (directPeerUsesHarnessTimeout(request)) extendHarnessDeadline?.()
      answer = await input.host(request, caller)
    } catch {
      answer = lost('PEER_DEV_HOST_OFFLINE')
    } finally {
      const left = (inFlight.get(peerId) ?? 1) - 1
      if (left === 0) inFlight.delete(peerId)
      else inFlight.set(peerId, left)
    }
    // The answer may have waited for seconds: a key removed meanwhile is not handed it.
    try {
      const current = (await input.keyring()).entries.find(
        (entry) => entry.senderKeyId === senderKeyId
      )
      if (!current || (current.revokedAt && Date.parse(current.revokedAt) <= now().getTime()))
        return refused(403, 'RELAY_SENDER_REVOKED')
    } catch {
      return lost('RELAY_KEYRING_UNAVAILABLE')
    }
    const own = keyring.entries.find((entry) => entry.senderKeyId === signing.keyId)
    if (!own) return lost('RELAY_KEYRING_UNAVAILABLE')
    const seal = (value: DirectDevAnswer) => {
      const at = now()
      return sealAuthenticatedRelayResult({
        command: opened.header,
        payloadType: 'device_response',
        payloadSchemaVersion: 1,
        plaintext: new TextEncoder().encode(
          JSON.stringify({ status: value.status, body: value.body })
        ),
        device: {
          keyId: signing.keyId,
          principalId: own.principalId ?? input.principalId,
          privateKey: signing.privateKey,
        },
        issuedAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + RESULT_LIFETIME_MS).toISOString(),
      })
    }
    try {
      return { status: 200, body: await seal(answer) }
    } catch (error) {
      // An answer too large to seal is told as such, sealed, rather than dropped.
      if (error instanceof AuthenticatedRelayError && error.code === 'RELAY_ENVELOPE_TOO_LARGE')
        return { status: 200, body: await seal(refused(507, 'PEER_DEV_TOO_LARGE')) }
      return refused(500, 'RELAY_RESULT_UNAVAILABLE')
    }
  }
}
