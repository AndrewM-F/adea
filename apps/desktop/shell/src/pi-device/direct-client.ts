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
// `createRelayDeviceCall`: only `post` differs. It posts each sealed envelope to the listener,
// trying the machine's addresses in order until one answers.
import { randomBytes } from 'node:crypto'

import { createRelayContent } from '@adea-ai/api-client/relay-content'
import { createRelayDeviceCall } from '@adea-ai/api-client/relay-device-fetch'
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
  PEER_DEV_COMMAND_LIFETIME_MS,
  PEER_DEV_PATH,
} from '../../../../../packages/types/src/peer-dev'

/** How long one pairing request may take. */
const PAIR_REQUEST_TIMEOUT_MS = 10_000
/** How long a keyring read from the listener is trusted before it is read again. */
const KEYRING_REFRESH_MS = 30_000

/** What Adea keeps for one directly paired machine. The secrets belong in the shell's secret store. */
export type DirectMachineRecord = Readonly<{
  /** `host:port` routes, tried in order. */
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
  constructor() {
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
  body: unknown
): Promise<{ status: number; body: unknown }> {
  const response = await fetchImpl(directUrl(address, path), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS),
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
    throw new DirectPairSessionRevokedError()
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
  for (const candidate of input.addresses) {
    try {
      answer = await postJson(fetchImpl, candidate, DIRECT_PAIR_HELLO_PATH, hello)
      address = candidate
      break
    } catch {
      // The next route.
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
  let cached: { keyring: AuthorizedSenderKeyring; at: number } | undefined
  // The route that answered last goes first next time.
  let routes = [...record.addresses]

  const tryRoutes = async (send: (address: string) => Promise<Response>): Promise<Response> => {
    let failure: unknown = new DirectPairError('DIRECT_PAIR_UNREACHABLE')
    for (const address of routes) {
      try {
        const response = await send(address)
        routes = [address, ...routes.filter((candidate) => candidate !== address)]
        return response
      } catch (error) {
        failure = error
      }
    }
    throw failure
  }

  const keyring = async (): Promise<AuthorizedSenderKeyring> => {
    if (cached && Date.now() - cached.at < KEYRING_REFRESH_MS) return cached.keyring
    try {
      const response = await tryRoutes((address) =>
        fetchImpl(directUrl(address, DIRECT_KEYRING_PATH), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS),
        })
      )
      const body = (await response.json().catch(() => null)) as { keyring?: unknown } | null
      const verified = await trustedKeyring(body?.keyring, record, revision, signing.publicKey)
      if (verified.revision > revision) {
        revision = verified.revision
        options.onRevision?.(revision)
      }
      cached = { keyring: verified, at: Date.now() }
      return verified
    } catch (error) {
      // A verified revocation or failed keyring verification must fail closed, without cached keys.
      // Only an unreachable listener falls back to the last keyring that verified.
      if (error instanceof DirectPairError && error.code === 'DIRECT_PAIR_KEYRING_INVALID') {
        cached = undefined
        throw error
      }
      if (cached) return cached.keyring
      throw error
    }
  }

  // The session asks the relay for one thing over a direct pairing: its content key wraps, which
  // the listener serves (direct-content-keys.ts). Approval needs no route: pairing approved it.
  const contentKeysPrefix = `/v1/workspaces/${encodeURIComponent(record.workspaceId)}/relay/content-keys/`
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if ((init.method ?? 'GET') !== 'GET' || !path.startsWith(contentKeysPrefix))
      throw new Error('DIRECT_SESSION_HAS_NO_APPROVAL_ROUTE')
    const keyId = decodeURIComponent(path.slice(contentKeysPrefix.length))
    const response = await tryRoutes((address) =>
      fetchImpl(directUrl(address, `${DIRECT_CONTENT_KEYS_PATH}${encodeURIComponent(keyId)}`), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS),
      })
    )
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
    keyring,
    post: (_path, envelope) =>
      tryRoutes((address) =>
        fetchImpl(directUrl(address, PI_DEVICE_RELAY_HOST_ENVELOPES_PATH), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(envelope),
          redirect: 'manual',
          signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS),
        })
      ),
    workspaceId: record.workspaceId,
    // A device-local machine is its own runtime node and primary device.
    runtimeNodeId: record.primaryDeviceId,
    deviceId: record.primaryDeviceId,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  // Dev requests (adea#315) go only to a route that just answered as this machine: its keyring,
  // signed by the pinned primary key, read from that same address. A route that answers as another
  // machine is skipped and never sent anything; the envelope is sealed to the pinned machine's key
  // either way.
  let devRoute: { address: string; at: number } | undefined
  const verifiedRoute = async (): Promise<string> => {
    if (devRoute && Date.now() - devRoute.at < KEYRING_REFRESH_MS) return devRoute.address
    let failure: unknown = new DirectPairError('DIRECT_PAIR_UNREACHABLE')
    for (const address of routes) {
      try {
        const response = await fetchImpl(directUrl(address, DIRECT_KEYRING_PATH), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(PAIR_REQUEST_TIMEOUT_MS),
        })
        const body = (await response.json().catch(() => null)) as { keyring?: unknown } | null
        const verified = await trustedKeyring(body?.keyring, record, revision, signing.publicKey)
        if (verified.revision > revision) {
          revision = verified.revision
          options.onRevision?.(revision)
        }
        cached = { keyring: verified, at: Date.now() }
        devRoute = { address, at: Date.now() }
        return address
      } catch (error) {
        // This machine revoked the session: final, whichever route said so.
        if (error instanceof DirectPairSessionRevokedError) throw error
        failure = error
      }
    }
    throw failure
  }
  const dev = createRelayDeviceCall({
    session,
    keyring,
    post: async (_path, envelope) => {
      const address = await verifiedRoute()
      try {
        return await fetchImpl(directUrl(address, PEER_DEV_PATH), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(envelope),
          redirect: 'manual',
          signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS),
        })
      } catch (error) {
        devRoute = undefined
        throw error
      }
    },
    // Short-lived: an operate command caught on the wire is worth little two minutes later.
    lifetimeMs: PEER_DEV_COMMAND_LIFETIME_MS,
    workspaceId: record.workspaceId,
    runtimeNodeId: record.primaryDeviceId,
    deviceId: record.primaryDeviceId,
    ...(options.sleep ? { sleep: options.sleep } : {}),
  })
  // Prompts and answers are sealed under the machine's content key, from the wraps it made for
  // this session; the session opens each wrap only when the machine's pinned primary signed it.
  const content = createRelayContent({ session, workspaceId: record.workspaceId })
  return {
    call,
    content,
    lead: createRelayLeadClient({
      call,
      workspaceId: record.workspaceId,
      content,
      ...(options.now ? { now: () => options.now!().getTime() } : {}),
    }),
    keyring,
    /** Dev requests for the machine's own Dev Runtime (packages/types/src/peer-dev.ts). */
    dev,
    routes: () => [...routes],
    /** This session's key, as the machine's keyring lists it. */
    senderKeyId: signing.keyId,
    /** The machine's own device id: it is its own runtime node and primary device. */
    deviceId: record.primaryDeviceId,
  }
}
