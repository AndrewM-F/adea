// Octy as a controller of this machine (adea#313): the check a Dev request Octy sends here goes
// through before this machine's Dev Runtime sees it, and Octy's grant here (Settings › Octy ›
// Machines). Octy's grant is a normal control grant this machine keeps, under `octy:<workspace>`
// (control-grants.ts `octyPeerId`), whichever machine runs Octy.
//
// Order: the assertion first (Octy's key, vouched for by the machine that sealed the envelope, and
// signed over this one request: octy-identity.ts), then whether that machine is the one the
// workspace names as Octy's now (a machine Octy moved away from is refused), then the grant: none
// asks this machine's person, as for any other controller (account-control-gate.ts), revoked
// refuses, `view` refuses work. The sending machine's own grant here plays no part: Octy is not it.
//
// The machine that runs Octy holds Octy's key, so it could also send as itself; the grant limits
// what Octy does, it is not a defence against that machine. A machine refuses Octy if it cannot
// tell which machine runs Octy now.
import type { AuthorizedSenderKey } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { piRelayKeyFingerprint } from '../../../../../packages/types/src/pi-device-relay'
import {
  PEER_DEV_OCTY_ASKED,
  parsePeerDevOctyAssertion,
  peerAccessAllows,
  type PeerAccess,
  type PeerAccessTier,
} from '../../../../../packages/types/src/peer-dev'
import {
  ControlGrantStoreError,
  OCTY_PEER_LABEL,
  octyPeerId,
  type ControlAccess,
  type ControlGrant,
  type ControlGrantStore,
} from './control-grants'
import type { PeerDevCaller } from './direct-dev'
import { verifyOctyDevRequest } from './octy-identity'
import type { RelayApprovalDecision } from './relay-keyring'

/** Which machine runs the workspace's Octy now, by device id; `off` for none; undefined unknown. */
export type OctyHost = Readonly<{ deviceId: string }> | 'off' | undefined

export type OctyRefusal = Readonly<{
  status: 403 | 503
  code:
    | 'OCTY_ASSERTION_INVALID'
    | 'OCTY_NOT_HOST'
    | 'OCTY_OFF'
    | 'OCTY_APPROVAL_REQUIRED'
    | 'OCTY_HOST_UNKNOWN'
    | 'CONTROL_GRANT_REQUIRED'
    | 'CONTROL_GRANT_PENDING'
    | 'CONTROL_GRANT_REVOKED'
    | 'CONTROL_GRANT_VIEW_ONLY'
    | 'CONTROL_GRANTS_UNAVAILABLE'
}>

export type OctyAdmission =
  | Readonly<{ caller: PeerDevCaller; refusal?: undefined }>
  | Readonly<{ refusal: OctyRefusal; caller?: undefined }>

/** What this machine's person is asked when Octy first reaches it. */
export type OctyAccessPrompt = Readonly<{
  /** The access Octy would get: what its first request needs. */
  access: ControlAccess
  /** Octy's key's code, as the machine that runs it shows it. */
  code: string
  /** The machine that runs Octy, as the keyring lists it. */
  host: AuthorizedSenderKey
}>

const refuse = (status: OctyRefusal['status'], code: OctyRefusal['code']): OctyAdmission => ({
  refusal: { status, code },
})

/** How long a prompt that went unanswered keeps Octy from raising another. */
export const OCTY_ASK_AGAIN_AFTER_MS = 10 * 60_000

export type OctyGate = (
  request: Readonly<{
    /** The `octy` field of the opened plaintext, unparsed. */
    assertion: unknown
    /** The envelope's command id, which Octy's signature covers. */
    commandId: string
    /** The request as it was sealed (the plaintext's `body`), unparsed. */
    request: unknown
    tier: PeerAccessTier
    /** The plaintext's `octyAsked`, unparsed: whether the sending machine's host asked first. */
    asked: unknown
    /**
     * The operation asked for. Octy reading its own grant here (`dev.machine.octyGet`, how its
     * machines tool lists machines) never asks this machine's person: without a grant it is refused.
     */
    operation?: string
    /** The keyring entry that sealed the envelope. */
    sender: AuthorizedSenderKey
  }>
) => Promise<OctyAdmission>

/**
 * The gate for one workspace. `workspaceId` is the one Octy's grant is kept under (the Adea
 * workspace, as Settings names it); `relayWorkspaceId` the one envelopes and the certificate name.
 */
export function createOctyGate(
  input: Readonly<{
    store: ControlGrantStore
    workspaceId: string
    relayWorkspaceId: string
    host: () => Promise<OctyHost>
    /** Asks this machine's person whether Octy may control it. Absent, Octy needs a grant first. */
    ask?: (prompt: OctyAccessPrompt) => Promise<RelayApprovalDecision>
    now?: () => Date
  }>
): OctyGate {
  const peerId = octyPeerId(input.workspaceId)
  const clock = () => (input.now?.() ?? new Date()).getTime()
  let asking = false
  let quietUntil = 0
  const answer = (prompt: OctyAccessPrompt, decision: RelayApprovalDecision) => {
    if (decision === false) {
      quietUntil = clock() + OCTY_ASK_AGAIN_AFTER_MS
      return
    }
    const record = decision === 'denied' ? input.store.deny : input.store.grant
    record({
      peerId,
      peerLabel: OCTY_PEER_LABEL,
      peerCode: prompt.code,
      peerKind: 'octy',
      workspaceId: input.workspaceId,
      access: prompt.access,
      direction: 'it-controls-this',
      via: 'account',
    })
  }
  return async (request) => {
    const assertion = parsePeerDevOctyAssertion(request.assertion)
    if (
      !assertion ||
      !(await verifyOctyDevRequest({
        assertion,
        workspaceId: input.relayWorkspaceId,
        commandId: request.commandId,
        request: request.request,
        sender: request.sender,
      }))
    )
      return refuse(403, 'OCTY_ASSERTION_INVALID')
    const host = await input.host().catch(() => undefined)
    if (host === undefined) return refuse(503, 'OCTY_HOST_UNKNOWN')
    if (host === 'off') return refuse(403, 'OCTY_OFF')
    if (host.deviceId !== request.sender.deviceId) return refuse(403, 'OCTY_NOT_HOST')
    // A change its host never asked about is refused before this machine's person is asked.
    if (request.tier !== 'read' && request.asked !== PEER_DEV_OCTY_ASKED)
      return refuse(403, 'OCTY_APPROVAL_REQUIRED')
    const code = await piRelayKeyFingerprint(assertion.key)
    let grant: ControlGrant | undefined
    try {
      grant = input.store.find(peerId, input.workspaceId)
    } catch (error) {
      if (error instanceof ControlGrantStoreError) return refuse(503, 'CONTROL_GRANTS_UNAVAILABLE')
      throw error
    }
    if (!grant) {
      if (!input.ask || request.operation === 'dev.machine.octyGet')
        return refuse(403, 'CONTROL_GRANT_REQUIRED')
      if (clock() < quietUntil) return refuse(403, 'CONTROL_GRANT_REQUIRED')
      if (!asking) {
        asking = true
        const prompt: OctyAccessPrompt = {
          access: request.tier === 'operate' ? 'full' : 'view',
          code,
          host: request.sender,
        }
        let approved = false
        void input
          .ask(prompt)
          .then((decision) => {
            approved = decision === true
            answer(prompt, decision)
          })
          // A prompt that failed is treated like one left unanswered. An approval that could not be
          // saved is asked for again at once: the person said yes, and nothing else would say why
          // Octy is still refused.
          .catch(() => {
            if (!approved) quietUntil = clock() + OCTY_ASK_AGAIN_AFTER_MS
          })
          .finally(() => {
            asking = false
          })
      }
      return refuse(403, 'CONTROL_GRANT_PENDING')
    }
    if (grant.revokedAt !== undefined) return refuse(403, 'CONTROL_GRANT_REVOKED')
    // The narrower of the grant and the sending machine's keyring entry.
    const access: PeerAccess =
      grant.access === 'full' && request.sender.scope !== 'content' ? 'full' : 'view'
    if (!peerAccessAllows(access, request.tier)) return refuse(403, 'CONTROL_GRANT_VIEW_ONLY')
    return { caller: { peerId, peerLabel: OCTY_PEER_LABEL, peerCode: code, access } }
  }
}

/** Octy's access to this machine, as Settings › Octy › Machines shows it. */
export function octyAccess(
  store: ControlGrantStore,
  workspaceId: string
): Readonly<{ access: 'off' | ControlAccess; grantId?: string }> {
  const grant = store.find(octyPeerId(workspaceId), workspaceId)
  if (!grant || grant.revokedAt !== undefined) return { access: 'off' }
  return { access: grant.access, grantId: grant.id }
}

/** Whether this machine's person turned Octy's access off, which no request of Octy's asks about. */
export function octyTurnedOff(store: ControlGrantStore, workspaceId: string): boolean {
  return store.find(octyPeerId(workspaceId), workspaceId)?.revokedAt !== undefined
}

/**
 * Sets Octy's access to this machine, as this machine's person chose it here: `off` revokes the
 * grant (and, with it, every grant on an SSH machine made from it: control-register.ts).
 */
export function setOctyAccess(
  store: ControlGrantStore,
  workspaceId: string,
  access: 'off' | ControlAccess
): Readonly<{ access: 'off' | ControlAccess; grantId?: string }> {
  const peerId = octyPeerId(workspaceId)
  const current = store.find(peerId, workspaceId)
  if (access === 'off') {
    store.revokePeer(peerId, workspaceId)
    return { access: 'off' }
  }
  if (current && current.revokedAt === undefined && current.access === access)
    return { access, grantId: current.id }
  const grant = store.grant({
    peerId,
    peerLabel: OCTY_PEER_LABEL,
    ...(current?.peerCode ? { peerCode: current.peerCode } : {}),
    peerKind: 'octy',
    workspaceId,
    access,
    direction: 'it-controls-this',
    via: 'account',
  })
  return { access, grantId: grant.id }
}
