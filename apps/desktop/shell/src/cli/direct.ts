// `adea serve --listen`'s side of direct pairing: the listener, the one-time codes `adea pair`
// asks for, and the direct keyring's approvals and revocations. The direct keyring always belongs
// to the device-local pairing. An explicitly enabled headless Dev Runtime can use that pairing
// while the Pi host serves a separate account workspace.
//
// `adea pair` and serve meet through two owner-only files (state.ts): the request id `adea pair`
// writes, and the code serve answers it with, which `adea pair` removes as it shows it. The code is
// never written to serve's log, which a background service keeps on disk.
import { join } from 'node:path'

import {
  relayEncryptionKeyPairFromPrivateKey,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  DIRECT_PAIR_CODE_TTL_MS,
  type DirectPairInvite,
} from '../../../../../packages/types/src/direct-pair'
import { piRelayKeyFingerprint } from '../../../../../packages/types/src/pi-device-relay'

import { createControlGate, type ControlGateWithCarryIn } from '../pi-device/control-gate'
import {
  controlGrantsPath,
  createControlGrantStore,
  type ControlGrantStore,
} from '../pi-device/control-grants'
import {
  DirectReverseOfferError,
  directReverseOfferDialable,
  openDirectReverseOffer,
  type DirectReverseOffer,
} from '../pi-device/direct-reverse-offer'

import { directContentKeyStatePath, directContentKeyWraps } from '../pi-device/direct-content-keys'
import {
  createDirectDevHandler,
  type DirectDevHandler,
  type PeerDevHost,
} from '../pi-device/direct-dev'
import { createPeerDevBridgeClient } from '../pi-device/peer-dev-bridge'
import { createPersistentReplayStore } from '../pi-device/persistent-replay'
import {
  approveDirectSession,
  directKeyringPath,
  directKeyringSessions,
  directOwnKeyIds,
  readDirectKeyring,
  revokeDirectSessions,
  type DirectKeyringInput,
} from '../pi-device/direct-keyring'
import {
  startDirectListener,
  type DirectListener,
  type DirectListenScope,
} from '../pi-device/direct-listener'
import { createDirectPairing } from '../pi-device/direct-pairing'
import type { PiDeviceLocalHost } from '../pi-device/local-credentials'
import { isDeviceLocalPairing } from '../pi-device/local-pairing'
import { deviceSigningKey } from '../pi-device/relay-keyring'
import {
  processAlive,
  readDirectPairRequest,
  readDirectPairRequestGrant,
  readServeStatus,
  removeStaleDirectPairCode,
  readRelayRevocations,
  requestDirectPairCode,
  takeDirectPairCode,
  withdrawDirectPairRequest,
  writeApprovedRelaySessions,
  writeDirectPairCode,
} from './state'

/** How often serve looks for an `adea pair` request and for revocations. */
const DIRECT_POLL_MS = 1_000
/** A request older than this is one `adea pair` gave up on: no code is issued for it. */
const DIRECT_PAIR_REQUEST_FRESH_MS = 15_000
/** A code `adea pair` has not taken by then is removed from disk (it stays live in memory). */
const DIRECT_PAIR_CODE_UNTAKEN_MS = 20_000
/** Offers to be controlled back that may wait for this machine's person at once. */
const MAX_PENDING_REVERSE_OFFERS = 4

/** What this machine's person compares before letting it control a machine that offered. */
type DirectReverseOfferPrompt = Readonly<{
  /** The offering session's code, as `adea sessions` lists it here. */
  code: string
  /** This machine's own code, which the offering machine showed when it paired. */
  machineCode: string
  label: string
  requestedAt: string
}>

export type DirectServiceOptions = Readonly<{
  dataDir: string
  scope: DirectListenScope
  /** The running Pi host, whichever pairing it serves. */
  host: () => PiDeviceLocalHost | undefined
  /** A device-local identity for the headless Dev Runtime, independent of the Pi host. */
  devPairing?: Pick<PiDeviceLocalHost, 'pairing' | 'identity'>
  log: (line: string) => void
  port?: number
  /** This machine's grants; the data directory's store when not named. */
  grants?: ControlGrantStore
  /**
   * Asks this machine's person whether to accept a paired machine's offer to be controlled from
   * here. Without it (or without `linkBack`) offers are refused.
   */
  confirmReverse?: (prompt: DirectReverseOfferPrompt) => Promise<boolean | 'denied'>
  /** Pairs this machine to the one that offered, with the code it sealed in the offer. */
  linkBack?: (offer: Readonly<{ invite: DirectPairInvite; label: string }>) => Promise<void>
  /** Which offered addresses may be dialed (a LAN or Tailscale route unless a test says otherwise). */
  dialable?: (address: string) => boolean
  /**
   * Runs Dev requests a paired session's grant admits (adea#315): this machine's Adea app through
   * its loopback bridge (peer-dev-bridge.ts) unless a test names another.
   */
  peerDev?: PeerDevHost
  /** This release's version, which `peer.hello` answers carry as the Adea Server install. */
  softwareVersion?: string
  /** Seams for tests. */
  start?: typeof startDirectListener
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}>

export type DirectService = Readonly<{
  routes: readonly string[]
  /** One poll round: an `adea pair` request, then revocations, then the sessions listing. */
  poll(): Promise<void>
  stop(): void
}>

/** Starts the listener. Throws when the scope has no address on this machine. */
export function startDirectService(options: DirectServiceOptions): DirectService {
  const localHost = () => {
    const host = options.host()
    return host && isDeviceLocalPairing(host.pairing) ? host : undefined
  }
  const directIdentity = () => localHost() ?? options.devPairing
  const keyringInput = (): DirectKeyringInput | undefined => {
    const host = directIdentity()
    return host
      ? {
          pairing: host.pairing,
          identity: host.identity,
          statePath: directKeyringPath(options.dataDir, host.pairing.controlPlaneWorkspaceId),
        }
      : undefined
  }
  const required = () => {
    const input = keyringInput()
    if (!input) throw new Error('this machine has no device-local pairing')
    return input
  }
  // Keyring changes run one at a time; a forward waits for the ones already queued.
  let chain: Promise<unknown> = Promise.resolve()
  // The verified keyring, kept in memory so an unauthenticated keyring read or envelope does not
  // cost a file read and a signature check. Every queued change drops it.
  let cached: { statePath: string; keyring: Promise<AuthorizedSenderKeyring> } | undefined
  const queue = <T>(step: () => Promise<T>): Promise<T> => {
    const next = chain.then(step).finally(() => {
      cached = undefined
    })
    chain = next.catch(() => undefined)
    return next
  }
  const currentKeyring = (): Promise<AuthorizedSenderKeyring> => {
    const input = required()
    if (cached?.statePath !== input.statePath) {
      const keyring = readDirectKeyring(input)
      cached = { statePath: input.statePath, keyring }
      keyring.catch(() => {
        if (cached?.keyring === keyring) cached = undefined
      })
    }
    return cached.keyring
  }
  let refusedRevision: number | undefined
  const grants =
    options.grants ?? createControlGrantStore({ path: controlGrantsPath(options.dataDir) })
  // This machine's own keys, derived once per keyring file (deriving signs the base keyring).
  let own: { statePath: string; keys: Promise<Set<string>> } | undefined
  const ownKeys = (input: DirectKeyringInput) => {
    if (own?.statePath !== input.statePath)
      own = { statePath: input.statePath, keys: directOwnKeyIds(input) }
    return own.keys
  }
  let gate: { statePath: string; check: ControlGateWithCarryIn } | undefined
  const gateFor = (input: DirectKeyringInput) => {
    if (gate?.statePath !== input.statePath)
      gate = {
        statePath: input.statePath,
        check: createControlGate({
          store: grants,
          workspaceId: input.pairing.controlPlaneWorkspaceId,
          via: 'direct',
          keyring: currentKeyring,
          own: () => ownKeys(input),
        }),
      }
    return gate.check
  }

  // Dev requests (adea#315): opened and checked against this machine's grants, then run by the app.
  const peerDev = options.peerDev ?? createPeerDevBridgeClient({ serveDataDir: options.dataDir })
  // The paired machine reached this one through serve, so it is told it runs Adea Server.
  const withServerInstall = (answer: Awaited<ReturnType<PeerDevHost>>) => {
    const body = answer.body
    if (answer.status !== 200 || !options.softwareVersion) return answer
    if (!body || typeof body !== 'object' || Array.isArray(body)) return answer
    return {
      ...answer,
      body: { ...body, install: { kind: 'server', version: options.softwareVersion } },
    }
  }
  // Envelopes from before this serve started are refused, and the ones seen since stay on disk,
  // so a restart neither reopens the replay window nor forgets what it already ran.
  const devStartedAt = new Date()
  const replay = createPersistentReplayStore(
    join(options.dataDir, 'components', 'machines', 'dev-replay.json')
  )
  let dev: { statePath: string; handle: DirectDevHandler } | undefined
  const devFor = (input: DirectKeyringInput) => {
    if (dev?.statePath !== input.statePath)
      dev = {
        statePath: input.statePath,
        handle: createDirectDevHandler({
          keyring: currentKeyring,
          workspaceId: input.pairing.controlPlaneWorkspaceId,
          deviceId: input.pairing.relay.primaryDeviceId,
          principalId: input.pairing.relay.principalId,
          relaySecrets: input.identity.relaySecrets,
          grants,
          replay,
          startedAt: devStartedAt,
          host: async (request, caller) => {
            const answer = await peerDev(request, caller)
            if (request.operation === 'peer.hello') return withServerInstall(answer)
            // Reading a terminal and following Pi Roam ask again and again: no lines for those.
            const follows =
              request.operation === 'peer.terminal.read' ||
              (request.operation === 'peer.roam' && request.body.kind !== 'call')
            if (!follows)
              options.log(`"${caller.peerLabel}" ran ${request.operation} here (${answer.status})`)
            return answer
          },
        }),
      }
    return dev.handle
  }

  // Offers to be controlled back, by the offering session, while this machine's person decides.
  const offers = new Set<string>()
  const decideOffer = async (
    input: DirectKeyringInput,
    offer: DirectReverseOffer,
    grantId: string,
    code: string
  ) => {
    const decision = await options.confirmReverse!({
      code,
      machineCode: await piRelayKeyFingerprint(input.pairing.relay.primarySigningPublicKey),
      label: offer.label,
      requestedAt: new Date().toISOString(),
    })
    if (decision !== true) {
      options.log(`declined "${offer.label}"'s offer to be controlled from this machine`)
      return
    }
    await options.linkBack!({ invite: offer.invite, label: offer.label })
    if (offer.reverseOnly) {
      // It asked only to be controlled from here: its own access here ends now, and its key
      // leaves the keyring on the next round.
      grants.revoke(grantId)
      options.log(
        `linked to "${offer.label}": this machine controls it, and it no longer controls this one`
      )
    } else {
      grants.setDirection(grantId, 'both')
      options.log(`linked back to "${offer.label}": this machine can now control it too`)
    }
  }
  const reverseOffer = async (body: unknown): Promise<{ status: number; body: unknown }> => {
    const input = keyringInput()
    if (!input || !options.confirmReverse || !options.linkBack)
      return { status: 404, body: { code: 'DIRECT_REVERSE_OFFER_CLOSED' } }
    const workspaceId = input.pairing.controlPlaneWorkspaceId
    let offer: DirectReverseOffer
    try {
      offer = await openDirectReverseOffer({
        body,
        keyring: await currentKeyring(),
        workspaceId,
        deviceId: input.pairing.relay.primaryDeviceId,
        deviceSigningKeyId: (await deviceSigningKey(input.identity)).keyId,
        encryption: await relayEncryptionKeyPairFromPrivateKey(
          input.identity.relaySecrets.encryptionPrivateKey
        ),
        replay,
      })
    } catch (error) {
      if (!(error instanceof DirectReverseOfferError)) throw error
      return {
        status: error.code === 'DIRECT_REVERSE_OFFER_SENDER_UNKNOWN' ? 403 : 400,
        body: { code: error.code },
      }
    }
    // Only a peer this machine still lets in may offer anything.
    const grant = grants.find(`key:${offer.senderKeyId}`, workspaceId)
    if (!grant || grant.revokedAt !== undefined)
      return { status: 403, body: { code: 'CONTROL_GRANT_REVOKED' } }
    if (!directReverseOfferDialable(offer, options.dialable))
      return { status: 400, body: { code: 'DIRECT_REVERSE_OFFER_INVALID' } }
    if (offers.has(offer.senderKeyId))
      return { status: 409, body: { code: 'DIRECT_REVERSE_OFFER_WAITING' } }
    if (offers.size >= MAX_PENDING_REVERSE_OFFERS)
      return { status: 429, body: { code: 'RATE_LIMITED' } }
    offers.add(offer.senderKeyId)
    const code = grant.peerCode ?? (await piRelayKeyFingerprint(offer.signingPublicKey))
    void decideOffer(input, offer, grant.id, code)
      .catch((error: unknown) =>
        options.log(`could not link back to "${offer.label}": ${(error as Error)?.message}`)
      )
      .finally(() => offers.delete(offer.senderKeyId))
    return { status: 202, body: { code: 'DIRECT_REVERSE_OFFER_WAITING' } }
  }

  const pairing = createDirectPairing({
    responder: () => {
      const host = directIdentity()
      return host
        ? {
            workspaceId: host.pairing.controlPlaneWorkspaceId,
            primaryDeviceId: host.pairing.relay.primaryDeviceId,
            primarySigningPublicKey: host.pairing.relay.primarySigningPublicKey,
          }
        : undefined
    },
    approve: (hello, grant) =>
      queue(async () => {
        const input = required()
        const keyring = await approveDirectSession(input, hello, grant.access)
        const entry = keyring.entries.find(
          (candidate) => candidate.signingPublicKey === hello.signingPublicKey
        )
        if (entry)
          grants.grant({
            peerId: `key:${entry.senderKeyId}`,
            peerLabel: hello.label,
            peerCode: await piRelayKeyFingerprint(hello.signingPublicKey),
            workspaceId: input.pairing.controlPlaneWorkspaceId,
            access: grant.access,
            direction: grant.direction,
            via: 'direct',
          })
        return keyring
      }),
    log: options.log,
  })
  const listener: DirectListener = (options.start ?? startDirectListener)({
    scope: options.scope,
    ...(options.port === undefined ? {} : { port: options.port }),
    pairing,
    host: localHost,
    keyringAvailable: () => directIdentity() !== undefined,
    keyring: currentKeyring,
    // Rotating a version writes its state, so a read runs in the keyring queue, after any revocation.
    contentKeyWraps: (recipientKeyId) =>
      queue(async () => {
        const input = required()
        return directContentKeyWraps({
          identity: input.identity,
          keyring: await readDirectKeyring(input),
          statePath: directContentKeyStatePath(input.statePath),
          recipientKeyId,
        })
      }),
    barrier: () => chain,
    gate: (envelope) => {
      const input = keyringInput()
      return input ? gateFor(input)(envelope) : Promise.resolve(undefined)
    },
    reverseOffer,
    dev: (envelope, extendHarnessDeadline) => {
      const input = keyringInput()
      return input
        ? devFor(input)(envelope, extendHarnessDeadline)
        : Promise.resolve({ status: 503, body: { code: 'RELAY_DEVICE_OFFLINE' } })
    },
    onKeyringRefused: (revision) => {
      if (refusedRevision === revision) return
      refusedRevision = revision
      options.log(
        `the Pi host holds a newer direct keyring than revision ${revision} on disk (was the keyring file deleted or restored?), so nothing is forwarded; paired sessions stay refused until it is resolved`
      )
    },
  })
  options.log(
    `listening for direct pairing on ${listener.advertised.join(', ')} (${options.scope === 'all' ? 'all interfaces' : options.scope === 'lan' ? 'LAN' : 'Tailscale'}); run adea pair to show a pairing code`
  )
  if (listener.exposesPublic)
    options.log(
      'warning: --listen=all also listens on a public address; the invite lists only private and Tailscale addresses, but anyone who can reach the port can try to pair while a code is live'
    )

  let answered: string | undefined
  let polling: Promise<void> | undefined
  const round = async () => {
    removeStaleDirectPairCode(options.dataDir, DIRECT_PAIR_CODE_UNTAKEN_MS)
    const requestId = readDirectPairRequest(options.dataDir, DIRECT_PAIR_REQUEST_FRESH_MS)
    if (requestId && requestId !== answered) {
      answered = requestId
      if (!directIdentity()) {
        options.log(
          'Direct pairing needs a device-local Pi host or an enabled headless Dev Runtime.'
        )
      } else {
        const { code, expiresAt } = pairing.issueCode(readDirectPairRequestGrant(options.dataDir))
        writeDirectPairCode(options.dataDir, {
          requestId,
          code,
          expiresAt: new Date(expiresAt).toISOString(),
          routes: listener.advertised,
        })
        options.log(
          `issued a pairing code, valid ${DIRECT_PAIR_CODE_TTL_MS / 60_000} minutes for one session`
        )
      }
    }
    const input = keyringInput()
    if (!input) return
    const workspaceId = input.pairing.controlPlaneWorkspaceId
    // Sessions paired before grants keep the access they had, as grants.
    await gateFor(input).carryIn()
    const before = await directKeyringSessions(input, await currentKeyring())
    const requested = new Set(readRelayRevocations(options.dataDir))
    // A grant revoked here (Settings, or another tool) revokes its key in the keyring too.
    const revokedGrants = new Set(
      grants
        .list()
        .filter(
          (grant) =>
            grant.via === 'direct' &&
            grant.workspaceId === workspaceId &&
            grant.revokedAt !== undefined &&
            grant.peerCode !== undefined &&
            grants.find(grant.peerId, workspaceId)?.revokedAt !== undefined
        )
        .map((grant) => grant.peerCode!)
    )
    for (const session of before)
      if (session.revokedAt === undefined && revokedGrants.has(session.fingerprint))
        requested.add(session.fingerprint)
    const keyring =
      requested.size > 0
        ? (
            await queue(() => revokeDirectSessions(input, requested)).then((result) => {
              for (const fingerprint of result.revoked)
                options.log(`revoked ${fingerprint}: it can no longer reach this machine`)
              return result
            })
          ).keyring
        : await currentKeyring()
    const sessions = await directKeyringSessions(input, keyring)
    // A key revoked in the keyring loses its grant too.
    for (const session of sessions)
      if (session.revokedAt !== undefined) {
        const entry = keyring.entries.find(
          (candidate) => candidate.senderKeyId === session.senderKeyId
        )
        if (entry) grants.revokePeer(`key:${entry.senderKeyId}`, workspaceId)
      }
    writeApprovedRelaySessions(
      options.dataDir,
      sessions.map((session) => ({
        fingerprint: session.fingerprint,
        kind: 'session' as const,
        access: session.access === 'view' ? ('content' as const) : ('commands' as const),
        approvedAt: session.approvedAt,
        ...(session.revokedAt === undefined ? {} : { revokedAt: session.revokedAt }),
      })),
      'direct'
    )
  }
  const poll = () => {
    polling ??= round()
      .catch((error: unknown) =>
        options.log(`direct pairing round failed: ${(error as Error)?.message}; retrying`)
      )
      .finally(() => {
        polling = undefined
      })
    return polling
  }
  const setTimer = options.setTimer ?? ((callback, ms) => setInterval(callback, ms))
  const clearTimer =
    options.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>))
  const timer = setTimer(() => void poll(), DIRECT_POLL_MS)
  return {
    routes: listener.advertised,
    poll,
    stop() {
      clearTimer(timer)
      pairing.close()
      listener.stop()
    },
  }
}

/** How long the desktop app waits for this machine's `adea serve` to issue a reverse code. */
const LOCAL_INVITE_WAIT_MS = 5_000
const LOCAL_INVITE_POLL_MS = 200

/**
 * The code a two-way link offers the other machine: issued by this machine's own
 * `adea serve --listen` (the CLI's data directory), the same way `adea pair` asks for one, marked
 * `both` so the grant it makes here says so. Undefined when serve is not listening here.
 */
export async function requestLocalServeInvite(
  dataDir: string,
  options: Readonly<{ sleep?: (ms: number) => Promise<void>; waitMs?: number }> = {}
): Promise<(DirectPairInvite & Readonly<{ expiresAt: string }>) | undefined> {
  const serve = readServeStatus(dataDir)
  if (!serve || serve.status === 'stopped' || !processAlive(serve.pid) || !serve.listening?.length)
    return undefined
  const requestId = requestDirectPairCode(dataDir, Date.now, { access: 'full', direction: 'both' })
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const waitMs = options.waitMs ?? LOCAL_INVITE_WAIT_MS
  for (let waited = 0; waited <= waitMs; waited += LOCAL_INVITE_POLL_MS) {
    const issued = takeDirectPairCode(dataDir, requestId)
    if (issued) return { code: issued.code, addresses: issued.routes, expiresAt: issued.expiresAt }
    await sleep(LOCAL_INVITE_POLL_MS)
  }
  withdrawDirectPairRequest(dataDir, requestId)
  return undefined
}
