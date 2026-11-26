// `adea serve --listen`'s side of direct pairing: the listener, the one-time codes `adea pair`
// asks for, and the direct keyring's approvals and revocations. It works only while the machine
// serves its device-local pairing (no account, no chosen workspace). A signed-in machine is
// reachable through Adea's relay and keeps its keyring there, so the listener then answers 503 and
// pairs nothing.
//
// `adea pair` and serve meet through two owner-only files (state.ts): the request id `adea pair`
// writes, and the code serve answers it with, which `adea pair` removes as it shows it. The code is
// never written to serve's log, which a background service keeps on disk.
import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import { DIRECT_PAIR_CODE_TTL_MS } from '../../../../../packages/types/src/direct-pair'

import { directContentKeyStatePath, directContentKeyWraps } from '../pi-device/direct-content-keys'
import {
  approveDirectSession,
  directKeyringPath,
  directKeyringSessions,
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
import {
  readDirectPairRequest,
  removeStaleDirectPairCode,
  readRelayRevocations,
  writeApprovedRelaySessions,
  writeDirectPairCode,
} from './state'

/** How often serve looks for an `adea pair` request and for revocations. */
const DIRECT_POLL_MS = 1_000
/** A request older than this is one `adea pair` gave up on: no code is issued for it. */
const DIRECT_PAIR_REQUEST_FRESH_MS = 15_000
/** A code `adea pair` has not taken by then is removed from disk (it stays live in memory). */
const DIRECT_PAIR_CODE_UNTAKEN_MS = 20_000

export type DirectServiceOptions = Readonly<{
  dataDir: string
  scope: DirectListenScope
  /** The running Pi host, whichever pairing it serves. */
  host: () => PiDeviceLocalHost | undefined
  log: (line: string) => void
  port?: number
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
  const keyringInput = (): DirectKeyringInput | undefined => {
    const host = localHost()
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
    if (!input) throw new Error('this machine is not serving its device-local agent')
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

  const pairing = createDirectPairing({
    responder: () => {
      const host = localHost()
      return host
        ? {
            workspaceId: host.pairing.controlPlaneWorkspaceId,
            primaryDeviceId: host.pairing.relay.primaryDeviceId,
            primarySigningPublicKey: host.pairing.relay.primarySigningPublicKey,
          }
        : undefined
    },
    approve: (hello) => queue(() => approveDirectSession(required(), hello)),
    log: options.log,
  })
  const listener: DirectListener = (options.start ?? startDirectListener)({
    scope: options.scope,
    ...(options.port === undefined ? {} : { port: options.port }),
    pairing,
    host: localHost,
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
      if (!localHost()) {
        options.log('adea pair needs this machine to serve without an account; run adea logout')
      } else {
        const { code, expiresAt } = pairing.issueCode()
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
    const requested = new Set(readRelayRevocations(options.dataDir))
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
    writeApprovedRelaySessions(
      options.dataDir,
      (await directKeyringSessions(input, keyring)).map((session) => ({
        fingerprint: session.fingerprint,
        kind: 'session' as const,
        access: 'commands' as const,
        approvedAt: session.approvedAt,
        ...(session.revokedAt === undefined ? {} : { revokedAt: session.revokedAt }),
      }))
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
