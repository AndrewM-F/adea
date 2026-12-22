// Adea's side of a direct pairing (packages/types/src/direct-pair.ts) and the transport that
// follows it. The shell runs it, not the window: the window cannot dial a LAN or tailnet address
// on its own, and the session's secrets stay in the shell.
//
// Pairing sends the session keys to list, runs CPace as the initiator, and checks the machine's
// tag before it sends its own, so a listener that does not hold the code never learns anything
// that confirms a guess. The machine's primary key arrives in CI, so the keyring that comes back is
// verified against a key the code vouched for, and only then pinned.
//
// After pairing, the relay modules (relay-lead and the rest) run unchanged over
// `createRelayDeviceCall`. Each POST uses a route verified against the pinned key.
// A failed POST changes route selection for the next command.
import { randomBytes } from 'node:crypto'

import { createRelayContent } from '@adea-ai/api-client/relay-content'
import { createRelayDeviceCall, RelayDeviceError } from '@adea-ai/api-client/relay-device-fetch'
import { createRelayLeadClient } from '@adea-ai/api-client/relay-lead'
import {
  createRelaySession,
  type RelaySessionRecord,
  type RelaySessionStore,
} from '@adea-ai/api-client/relay-session'
import {
  generateRelayEncryptionKeyPair,
  relayEncryptionKeyPairFromPrivateKey,
  relaySigningKeyId,
  relaySigningKeyPairFromSeed,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { CpaceAbort, startCpace } from '../../../../../packages/types/src/cpace'
import type { DirectConnection } from '../../../../../packages/types/src/dev-runtime'
import {
  canonicalDirectPairCode,
  DIRECT_CONTENT_KEYS_PATH,
  DIRECT_KEYRING_PATH,
  DIRECT_PAIR_CONFIRM_PATH,
  DIRECT_PAIR_HELLO_PATH,
  DIRECT_PAIR_SHARE_PATH,
  directPairCi,
  directPairSid,
  encodeDirectPairBytes,
  isDirectPairAddress,
  parseDirectPairShareReply,
  parseDirectPairWelcome,
} from '../../../../../packages/types/src/direct-pair'
import {
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_TIMEOUT_MS,
  piRelayKeyFingerprint,
} from '../../../../../packages/types/src/pi-device-relay'
import {
  DIRECT_PEER_HARNESS_TIMEOUT_MS,
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_PATH,
  PEER_DEV_REQUEST_PATH,
  directPeerUsesHarnessTimeout,
  type PeerDevRequest,
} from '../../../../../packages/types/src/peer-dev'

/** How long one pairing request may take. */
const PAIR_REQUEST_TIMEOUT_MS = 10_000
/** How long a keyring read from the listener is trusted before it is read again. */
const KEYRING_REFRESH_MS = 30_000
const ROUTE_PROBE_TIMEOUT_MS = 1_500
const ROUTE_INITIAL_BACKOFF_MS = 500
const ROUTE_MAX_BACKOFF_MS = 30_000
export const DIRECT_ROUTE_LIMIT = 8

export function isDirectRouteFresh(observedAt: number, now: number): boolean {
  const elapsed = now - observedAt
  return elapsed >= 0 && elapsed < KEYRING_REFRESH_MS
}

/** What Adea keeps for one directly paired machine. The secrets belong in the shell's secret store. */
export type DirectMachineRecord = Readonly<{
  /** `host:port` routes supplied by the verified pairing. */
  addresses: readonly string[]
  workspaceId: string
  primaryDeviceId: string
  primarySigningPublicKey: string
  /** The newest keyring revision seen; an older one is never trusted again. */
  revision: number
  /** Seed of the session signing key (base64url). Secret. */
  signingSeed: string
  /** The session's X25519 private key (base64url). Secret. */
  encryptionPrivateKey: string
}>

export class DirectPairError extends Error {
  constructor(
    readonly code:
      | 'DIRECT_PAIR_CODE_INVALID'
      | 'DIRECT_PAIR_ADDRESS_INVALID'
      | 'DIRECT_PAIR_UNREACHABLE'
      | 'DIRECT_PAIR_REFUSED'
      | 'DIRECT_PAIR_WRONG_CODE'
      | 'DIRECT_PAIR_KEYRING_INVALID',
    readonly detail?: string
  ) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = 'DirectPairError'
  }
}

/** A successfully verified keyring explicitly no longer authorizes this session. */
export class DirectPairSessionRevokedError extends DirectPairError {
  constructor(readonly revision?: number) {
    super('DIRECT_PAIR_KEYRING_INVALID', 'this session is not listed')
    this.name = 'DirectPairSessionRevokedError'
  }
}

/**
 * The one URL this module dials: a path on a machine the person paired with directly, at one of the
 * `host:port` routes `adea pair` printed (a Tailscale or LAN address, checked by
 * `isDirectPairAddress` before pairing). Plain HTTP is deliberate: the pairing is CPace and
 * everything after it is a sealed relay envelope, so the transport carries nothing a listener can
 * use. docs/privacy.md, "Adea listens on the network in one case only".
 */
export function directUrl(address: string, path: string): string {
  return `http://${address}${path}`
}

async function postJson(
  fetchImpl: typeof fetch,
  address: string,
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS)
  const response = await fetchImpl(directUrl(address, path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  })
  return { status: response.status, body: await response.json().catch(() => null) }
}

function refusal(answer: { status: number; body: unknown }): DirectPairError {
  const code = (answer.body as { code?: unknown } | null)?.code
  if (code === 'DIRECT_PAIR_WRONG_CODE') return new DirectPairError('DIRECT_PAIR_WRONG_CODE')
  return new DirectPairError(
    'DIRECT_PAIR_REFUSED',
    typeof code === 'string' && /^[A-Z_]{1,64}$/.test(code) ? code : `HTTP ${answer.status}`
  )
}

/** Verifies a keyring against the pinned primary key, and that it lists this session's key live. */
async function trustedKeyring(
  keyring: unknown,
  pin: Pick<DirectMachineRecord, 'workspaceId' | 'primaryDeviceId' | 'primarySigningPublicKey'>,
  minimumRevision: number,
  signingPublicKey: string
): Promise<AuthorizedSenderKeyring> {
  let verified: AuthorizedSenderKeyring
  try {
    verified = await verifyAuthorizedSenderKeyring({
      keyring,
      pinned: {
        primaryDeviceId: pin.primaryDeviceId,
        keyId: await relaySigningKeyId('device', pin.primarySigningPublicKey),
        publicKey: pin.primarySigningPublicKey,
      },
      workspaceId: pin.workspaceId,
      minimumRevision,
    })
  } catch {
    throw new DirectPairError('DIRECT_PAIR_KEYRING_INVALID')
  }
  if (
    !verified.entries.some(
      (entry) => entry.signingPublicKey === signingPublicKey && entry.revokedAt === undefined
    )
  )
    throw new DirectPairSessionRevokedError(verified.revision)
  return verified
}

export type DirectPairResult = Readonly<{
  record: DirectMachineRecord
  keyring: AuthorizedSenderKeyring
  /** The machine's code, as `adea sessions` and its status show it. */
  machineFingerprint: string
  /** This session's code, as `adea sessions` lists it on the machine. */
  sessionFingerprint: string
}>

/**
 * Pairs with a machine running `adea serve --listen`, from the code and addresses `adea pair`
 * printed. The first address that answers is used for the whole run; all are kept as routes.
 */
export async function pairDirectMachine(
  input: Readonly<{
    addresses: readonly string[]
    code: string
    label: string
    fetchImpl?: typeof fetch
    random?: (length: number) => Uint8Array
    /** Which addresses may be dialled; never this machine or link-local (tests use loopback). */
    dialable?: (address: string) => boolean
  }>
): Promise<DirectPairResult> {
  const fetchImpl = input.fetchImpl ?? fetch
  const random = input.random ?? ((length: number) => new Uint8Array(randomBytes(length)))
  const prs = canonicalDirectPairCode(input.code)
  if (!prs) throw new DirectPairError('DIRECT_PAIR_CODE_INVALID')
  if (input.addresses.length === 0 || !input.addresses.every(input.dialable ?? isDirectPairAddress))
    throw new DirectPairError('DIRECT_PAIR_ADDRESS_INVALID')

  const signingSeed = encodeDirectPairBytes(random(32))
  const signing = await relaySigningKeyPairFromSeed('session', signingSeed)
  const encryption = await generateRelayEncryptionKeyPair()
  const nonce = random(32)
  const hello = {
    nonce: encodeDirectPairBytes(nonce),
    label: input.label,
    signingPublicKey: signing.publicKey,
    encryptionPublicKey: encryption.publicKey,
  }

  let address: string | undefined
  let answer: { status: number; body: unknown } | undefined
  if (input.addresses.length === 1) {
    const candidate = input.addresses[0]!
    try {
      answer = await postJson(fetchImpl, candidate, DIRECT_PAIR_HELLO_PATH, hello)
      address = candidate
    } catch {
      // Unreachable.
    }
  } else {
    // Race candidate addresses in parallel so a firewalled route does not stall pairing for 10s.
    const controllers = input.addresses.map(() => new AbortController())
    const abortOthers = (winnerIndex: number) => {
      for (const [index, controller] of controllers.entries()) {
        if (index !== winnerIndex) controller.abort()
      }
    }
    let fallback: { address: string; answer: { status: number; body: unknown } } | undefined
    const won = await new Promise<
      { address: string; answer: { status: number; body: unknown } } | undefined
    >((resolve) => {
      let remaining = input.addresses.length
      let settled = false
      const finish = (
        value: { address: string; answer: { status: number; body: unknown } } | undefined
      ) => {
        if (settled) return
        settled = true
        resolve(value)
      }
      for (const [index, candidate] of input.addresses.entries()) {
        postJson(fetchImpl, candidate, DIRECT_PAIR_HELLO_PATH, hello, controllers[index]!.signal)
          .then((candidateAnswer) => {
            if (candidateAnswer.status === 200) {
              abortOthers(index)
              finish({ address: candidate, answer: candidateAnswer })
              return
            }
            if (!fallback) fallback = { address: candidate, answer: candidateAnswer }
          })
          .catch(() => undefined)
          .finally(() => {
            remaining -= 1
            if (remaining === 0) finish(fallback)
          })
      }
    })
    if (won) {
      address = won.address
      answer = won.answer
    }
  }
  if (!address || !answer) throw new DirectPairError('DIRECT_PAIR_UNREACHABLE')
  if (answer.status !== 200) throw refusal(answer)
  const welcome = parseDirectPairWelcome(answer.body)
  if (!welcome) throw new DirectPairError('DIRECT_PAIR_REFUSED', 'malformed welcome')

  const party = startCpace('initiator', {
    prs,
    ci: directPairCi(hello, welcome),
    sid: directPairSid(nonce, welcome.nonce),
  })
  const shared = await postJson(fetchImpl, address, DIRECT_PAIR_SHARE_PATH, {
    runId: welcome.runId,
    share: encodeDirectPairBytes(party.share),
  })
  if (shared.status !== 200) throw refusal(shared)
  const reply = parseDirectPairShareReply(shared.body)
  if (!reply) throw new DirectPairError('DIRECT_PAIR_REFUSED', 'malformed share')
  let confirmation: Uint8Array
  try {
    const finished = party.finish({ share: reply.share })
    // The machine's tag first: a listener without the code gets nothing more from this run.
    finished.verifyPeer(reply.confirmation)
    confirmation = finished.confirmation
  } catch (error) {
    if (!(error instanceof CpaceAbort)) throw error
    // Ends the run on the machine at once, so the failed attempt is counted now rather than when
    // the run times out. The tag is all zeros: it tells the machine nothing.
    await postJson(fetchImpl, address, DIRECT_PAIR_CONFIRM_PATH, {
      runId: welcome.runId,
      confirmation: encodeDirectPairBytes(new Uint8Array(64)),
    }).catch(() => undefined)
    throw new DirectPairError('DIRECT_PAIR_WRONG_CODE')
  }
  const confirmed = await postJson(fetchImpl, address, DIRECT_PAIR_CONFIRM_PATH, {
    runId: welcome.runId,
    confirmation: encodeDirectPairBytes(confirmation),
  })
  if (confirmed.status !== 200) throw refusal(confirmed)
  const keyring = await trustedKeyring(
    (confirmed.body as { keyring?: unknown } | null)?.keyring,
    welcome,
    1,
    signing.publicKey
  )
  return {
    record: {
      addresses: [address, ...input.addresses.filter((candidate) => candidate !== address)],
      workspaceId: welcome.workspaceId,
      primaryDeviceId: welcome.primaryDeviceId,
      primarySigningPublicKey: welcome.primarySigningPublicKey,
      revision: keyring.revision,
      signingSeed,
      encryptionPrivateKey: encryption.privateKey,
    },
    keyring,
    machineFingerprint: await piRelayKeyFingerprint(welcome.primarySigningPublicKey),
    sessionFingerprint: await piRelayKeyFingerprint(signing.publicKey),
  }
}

function memoryStore(record: RelaySessionRecord): RelaySessionStore {
  let current = record
  return {
    load: async () => current,
    save: async (next) => {
      current = next
    },
  }
}

/**
 * The sealed calls to a directly paired machine. `onRevision` hears each newer keyring revision,
 * so the caller keeps the record's revision current and never trusts an older one again.
 */
export async function openDirectMachineSession(
  record: DirectMachineRecord,
  options: Readonly<{
    fetchImpl?: typeof fetch
    now?: () => Date
    onRevision?: (revision: number) => void
    sleep?: (ms: number) => Promise<void>
  }> = {}
) {
  const fetchImpl = options.fetchImpl ?? fetch
  const signing = await relaySigningKeyPairFromSeed('session', record.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(record.encryptionPrivateKey)
  let revision = record.revision
  const now = () => options.now?.().getTime() ?? Date.now()
  const addresses = [...new Set(record.addresses)]
  type Route = { address: string; keyring: AuthorizedSenderKeyring; at: number; rttMs: number }
  type Failure = { count: number; retryAt: number; error: unknown }
  const failed = new Map<string, Failure>()
  let selected: Route | undefined
  let lastVerified: Route | undefined
  let lastError: DirectConnection['lastError']
  let probing: Promise<Route> | undefined
  let settling: Promise<void> | undefined
  let revoked: DirectPairSessionRevokedError | undefined

  function failRoute(address: string, error: unknown): void {
    const count = Math.min((failed.get(address)?.count ?? 0) + 1, 16)
    const retryAt =
      now() + Math.min(ROUTE_INITIAL_BACKOFF_MS * 2 ** (count - 1), ROUTE_MAX_BACKOFF_MS)
    failed.set(address, { count, retryAt, error })
    if (selected?.address === address) selected = undefined
  }

  function observeRevision(next: number): void {
    if (next <= revision) return
    revision = next
    options.onRevision?.(next)
  }

  async function probeRoute(address: string): Promise<Route> {
    const started = performance.now()
    const response = await fetchImpl(directUrl(address, DIRECT_KEYRING_PATH), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(ROUTE_PROBE_TIMEOUT_MS),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new DirectPairError('DIRECT_PAIR_UNREACHABLE')
    }
    const body = (await response.json().catch(() => null)) as { keyring?: unknown } | null
    const keyring = await trustedKeyring(body?.keyring, record, revision, signing.publicKey)
    return { address, keyring, at: now(), rttMs: performance.now() - started }
  }

  function availableAddresses(): string[] {
    const at = now()
    return addresses.filter((address) => (failed.get(address)?.retryAt ?? -Infinity) <= at)
  }

  function probeRoutes(candidates: readonly string[], waitForAll = false): Promise<Route> {
    if (probing) return probing
    if (candidates.length === 0) {
      selected = undefined
      lastError = 'unreachable'
      return Promise.reject(new DirectPairError('DIRECT_PAIR_UNREACHABLE'))
    }
    let resolveFast!: (route: Route) => void
    let rejectFast!: (error: unknown) => void
    let fastSettled = false
    const fast = new Promise<Route>((resolve, reject) => {
      resolveFast = (value) => {
        if (fastSettled) return
        fastSettled = true
        resolve(value)
      }
      rejectFast = (error) => {
        if (fastSettled) return
        fastSettled = true
        reject(error)
      }
    })

    const verified: Route[] = []
    let revocation: DirectPairSessionRevokedError | undefined
    const allSettled = Promise.all(
      candidates.map((address) =>
        probeRoute(address).then(
          (candidate) => {
            failed.delete(address)
            verified.push(candidate)
            observeRevision(candidate.keyring.revision)
            if (
              !revoked &&
              candidate.keyring.revision === revision &&
              (!selected ||
                selected.keyring.revision < revision ||
                candidate.rttMs < selected.rttMs)
            ) {
              lastVerified = candidate
              if (lastError !== 'outcome_unknown') lastError = undefined
              selected = candidate
            }
            // Return the first verified route immediately so a dead/firewalled route does not
            // stall attach for ROUTE_PROBE_TIMEOUT_MS, while remaining probes finish settling.
            if (!waitForAll && !revoked && candidate.keyring.revision === revision) {
              resolveFast(candidate)
            }
          },
          (reason) => {
            if (reason instanceof DirectPairSessionRevokedError) {
              if (!revocation || (reason.revision ?? -1) >= (revocation.revision ?? -1))
                revocation = reason
              observeRevision(reason.revision ?? revision)
              if ((reason.revision ?? revision) >= revision) {
                selected = undefined
                lastError = 'revoked'
                revoked = reason
              }
            } else {
              failRoute(address, reason)
            }
          }
        )
      )
    )
      .then(() => {
        if (revocation && (revocation.revision ?? revision) >= revision) {
          selected = undefined
          lastError = 'revoked'
          revoked = revocation
          rejectFast(revocation)
          return
        }
        const best = verified
          .filter(
            (candidate) => candidate.keyring.revision === revision && !failed.has(candidate.address)
          )
          .toSorted((left, right) => left.rttMs - right.rttMs)[0]
        if (best) {
          lastVerified = best
          // A new route proves reachability, but cannot tell us whether an earlier command ran.
          if (lastError !== 'outcome_unknown') lastError = undefined
          selected = best
          resolveFast(best)
          return
        }
        selected = undefined
        const invalid = [...failed.values()].find(
          ({ error }) =>
            error instanceof DirectPairError && error.code === 'DIRECT_PAIR_KEYRING_INVALID'
        )
        lastError = invalid ? 'identity' : 'unreachable'
        rejectFast(invalid?.error ?? new DirectPairError('DIRECT_PAIR_UNREACHABLE'))
      })
      .finally(() => {
        probing = undefined
        settling = undefined
      })

    settling = allSettled
    probing = waitForAll ? allSettled.then(() => fast) : fast
    return probing
  }

  async function route(refresh = false): Promise<Route> {
    if (revoked) throw revoked
    const ready = selected
    const eligible = availableAddresses()
    if (!refresh && ready && isDirectRouteFresh(ready.at, now())) {
      // A healthy route keeps serving while a previously failed address is rechecked.
      if (eligible.some((address) => failed.has(address)))
        void probeRoutes(eligible, true).catch(() => undefined)
      return ready
    }
    // A completed fast probe may still point to the route that just lost a reply.
    if (!ready && lastError === 'outcome_unknown' && settling) {
      await settling
      return route(refresh)
    }
    return probeRoutes(refresh ? addresses : eligible, refresh)
  }

  const keyring = async (request?: { refresh?: boolean }): Promise<AuthorizedSenderKeyring> =>
    (await route(request?.refresh)).keyring

  async function checkDiscoveredRoutes(discovered: readonly string[]): Promise<string> {
    // Let an existing probe finish before checking the extra addresses. In particular, a signed
    // revocation from the existing probe must take effect before the new address can be accepted.
    await settling?.catch(() => undefined)
    if (revoked) throw revoked
    const verified = await probeRoutes([...new Set([...addresses, ...discovered])], true)
    if (!addresses.includes(verified.address))
      addresses.splice(
        0,
        addresses.length,
        verified.address,
        ...addresses.slice(0, DIRECT_ROUTE_LIMIT - 1)
      )
    return verified.address
  }

  async function postOnce(
    path: string,
    envelope: unknown,
    timeoutMs = PI_DEVICE_RELAY_TIMEOUT_MS
  ): Promise<Response> {
    const { address } = await route()
    let response: Response
    try {
      response = await fetchImpl(directUrl(address, path), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      failRoute(address, error)
      lastError = 'outcome_unknown'
      throw new RelayDeviceError('RELAY_OUTCOME_UNKNOWN', 0)
    }
    if (response.status >= 500 || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined)
      failRoute(address, new DirectPairError('DIRECT_PAIR_UNREACHABLE'))
      lastError = 'outcome_unknown'
      throw new RelayDeviceError('RELAY_OUTCOME_UNKNOWN', response.status)
    }
    return response
  }

  // The session asks the relay for one thing over a direct pairing: its content key wraps, which
  // the listener serves (direct-content-keys.ts). Approval needs no route: pairing approved it.
  const contentKeysPrefix = `/v1/workspaces/${encodeURIComponent(record.workspaceId)}/relay/content-keys/`
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if ((init.method ?? 'GET') !== 'GET' || !path.startsWith(contentKeysPrefix))
      throw new Error('DIRECT_SESSION_HAS_NO_APPROVAL_ROUTE')
    const keyId = decodeURIComponent(path.slice(contentKeysPrefix.length))
    const verified = await route().catch((error) => {
      if (error instanceof DirectPairSessionRevokedError) return undefined
      throw error
    })
    if (!verified) return { wraps: [] } as T
    const { address } = verified
    const response = await fetchImpl(
      directUrl(address, `${DIRECT_CONTENT_KEYS_PATH}${encodeURIComponent(keyId)}`),
      {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS),
      }
    ).catch((error) => {
      failRoute(address, error)
      throw error
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw new DirectPairError('DIRECT_PAIR_UNREACHABLE')
    }
    return (await response.json()) as T
  }

  const session = createRelaySession({
    request,
    workspaceId: record.workspaceId,
    ...(options.now ? { now: options.now } : {}),
    store: memoryStore({
      key: { keyId: signing.keyId, publicKey: signing.publicKey, privateKey: signing.privateKey },
      encryption,
      primary: {
        workspaceId: record.workspaceId,
        primaryDeviceId: record.primaryDeviceId,
        keyId: await relaySigningKeyId('device', record.primarySigningPublicKey),
        publicKey: record.primarySigningPublicKey,
        revision,
      },
    }),
  })
  const call = createRelayDeviceCall({
    session,
    keyring: () => keyring(),
    post: (_path, envelope) => postOnce(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, envelope),
    singleAttempt: true,
    workspaceId: record.workspaceId,
    // A device-local machine is its own runtime node and primary device.
    runtimeNodeId: record.primaryDeviceId,
    deviceId: record.primaryDeviceId,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  const devCall = (timeoutMs: number) =>
    createRelayDeviceCall({
      session,
      keyring: () => keyring(),
      post: (_path, envelope) => postOnce(PEER_DEV_PATH, envelope, timeoutMs),
      singleAttempt: true,
      lifetimeMs: PEER_DEV_COMMAND_LIFETIME_MS,
      workspaceId: record.workspaceId,
      runtimeNodeId: record.primaryDeviceId,
      deviceId: record.primaryDeviceId,
      ...(options.sleep ? { sleep: options.sleep } : {}),
    })
  const regularDevCall = devCall(PI_DEVICE_RELAY_TIMEOUT_MS)
  const harnessDevCall = devCall(DIRECT_PEER_HARNESS_TIMEOUT_MS)
  // Prompts and answers are sealed under the machine's content key, from the wraps it made for
  // this session; the session opens each wrap only when the machine's pinned primary signed it.
  const content = createRelayContent({ session, workspaceId: record.workspaceId })
  return {
    call,
    content,
    connection: (): DirectConnection => ({
      ...(lastVerified
        ? {
            route: {
              address: lastVerified.address,
              roundTripMs: Math.round(lastVerified.rttMs),
              observedAt: new Date(lastVerified.at).toISOString(),
              current: selected !== undefined && isDirectRouteFresh(lastVerified.at, now()),
            },
          }
        : {}),
      ...(lastError ? { lastError } : {}),
    }),
    lead: createRelayLeadClient({
      call,
      workspaceId: record.workspaceId,
      content,
      ...(options.now ? { now: () => options.now!().getTime() } : {}),
    }),
    keyring,
    /** Dev requests for the machine's own Dev Runtime (packages/types/src/peer-dev.ts). */
    dev: (command: PeerDevRequest) => {
      const send = directPeerUsesHarnessTimeout(command) ? harnessDevCall : regularDevCall
      return send({ method: 'POST', path: PEER_DEV_REQUEST_PATH, body: command })
    },
    checkDiscoveredRoutes,
    routes: () =>
      selected
        ? [selected.address, ...addresses.filter((address) => address !== selected?.address)]
        : [...addresses],
    /** This session's key, as the machine's keyring lists it. */
    senderKeyId: signing.keyId,
    /** The machine's own device id: it is its own runtime node and primary device. */
    deviceId: record.primaryDeviceId,
  }
}
