// `adea run "<prompt>"`: a check that this machine's own Pi host can run one lead turn
// (adea-ai/adea#258). It is a setup check, not a chat client, and it never records the turn in
// the workspace.
//
// The command signs as this machine's own device key, which the workspace's keyring lists (verified
// from the genesis device this machine pinned), and sends the turn straight to the host on
// loopback. When the host opens the workspace content keys from this machine's wraps
// (`features.contentKeyWraps`, adea-ai/adea#266), the prompt is sealed under the workspace content
// key, as a browser's would be. On a machine's own device-local workspace, or a host without that
// feature, it is a local check: sealed with this machine's own content-key root, which proves the
// host takes, runs and answers a turn, but not that it can open workspace content.
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  createRelayDeviceCall,
  type RelayDeviceOptions,
} from '@adea-ai/api-client/relay-device-fetch'
import {
  createRelayLeadClient,
  RelayLeadError,
  type RelayLeadIntent,
} from '@adea-ai/api-client/relay-lead'
import { createRelayLeadTurn } from '@adea-ai/api-client/relay-lead-turn'
import { createRelaySession, type RelaySessionRecord } from '@adea-ai/api-client/relay-session'
import type { ApiLeadTurnStatus } from '@adea-ai/api-client'
import {
  deriveContentKey,
  openContent,
  sealContent,
  contentKeyWrapSigners,
  unwrapContentKey,
  type ContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import {
  relayEncryptionKeyPairFromPrivateKey,
  keyringGenesis,
  relaySigningKeyId,
  relaySigningKeyPairFromSeed,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { DEVICE_LEAD_PROFILE_PIN } from '../../../../../packages/types/src/device-lead-profile'
import { PI_DEVICE_RELAY_HOST_ENVELOPES_PATH } from '../../../../../packages/types/src/pi-device-relay'
import type { VaultKeyStore } from '../dev-runtime/vault'
import { recordLeadStep } from '../local-agent/lead-record'
import { piSyncWrapsPath } from '../pi-device/sync/content-keys'
import {
  derivePiDeviceIdentity,
  loadPiDeviceSeed,
  PI_DEVICE_SEED_SERVICE,
} from '../pi-device/identity'
import type { PiDeviceIdentity } from '../pi-device/identity'

/** The content key version `adea run` seals with; the host derives every version from its root. */
const RUN_CKV = 1
/** How long the host has to admit and run the turn. */
const RUN_INTENT_LIFETIME_MS = 10 * 60_000
/** How often the turn's state is read while it runs. */
const RUN_POLL_MS = 1_000

export class RunError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'RunError'
  }
}

/** A model selection the person already made: `msel_<32 hex>:<revision>`. */
export type RunModelSelection = Readonly<{ selectionRef: string; selectionRevision: number }>

const SELECTION = /^(msel_[0-9a-f]{32}):([1-9][0-9]{0,8})$/

export function parseRunModel(value: string): RunModelSelection {
  const match = SELECTION.exec(value)
  if (!match) throw new RunError('RUN_MODEL_INVALID')
  return { selectionRef: match[1]!, selectionRevision: Number(match[2]) }
}

/** This machine's end of its host: who it is in the keyring, and how a sealed call reaches the host. */
export type RunDeviceSession = Readonly<{
  /** The Control Plane workspace the host serves. */
  workspaceId: string
  principalId: string
  deviceId: string
  /** `workspace`: sealed under the workspace content key; `local`: this machine's own root. */
  contentMode: RunContentMode
  content: RunContent
  lead: ReturnType<typeof createRelayLeadClient>
  /** A sealed control call to the host, signed as this machine. */
  call: ReturnType<typeof createRelayDeviceCall>
}>

export type RunContentMode = 'workspace' | 'local'

type Seal = Readonly<{ ckv: number; nonce: string; ciphertext: string }>

/** How `adea run` seals the prompt and opens the reply for the workspace the host serves. */
export type RunContent = Readonly<{
  sealField(messageId: string, field: string, plaintext: string): Promise<Seal>
  openField(messageId: string, field: string, seal: Seal): Promise<string>
}>

/**
 * The workspace content key when the host opens it from this machine's wraps, as every host of an
 * account workspace does; this machine's own root on its device-local workspace (`local`), whose
 * host derives its keys from that root.
 */
export function runContentMode(
  input: Readonly<{ features: unknown; local: boolean }>
): RunContentMode {
  const features = input.features as { contentKeyWraps?: unknown } | null | undefined
  return !input.local && features?.contentKeyWraps === true ? 'workspace' : 'local'
}

/**
 * The keyring the host holds, verified against the genesis device this machine pinned when it
 * paired, and this machine's own entry in it. With no pin, a keyring this machine signed itself (it
 * serves its device-local workspace) is verified against its own key (`local`).
 */
export async function readRunKeyring(
  input: Readonly<{
    dataDir: string
    store: VaultKeyStore
    identity: PiDeviceIdentity
    /** The Control Plane workspace of the host serve runs now; only its keyring is read. */
    workspaceId: string
  }>
): Promise<
  Readonly<{
    keyring: AuthorizedSenderKeyring
    primary: Readonly<{ primaryDeviceId: string; keyId: string; publicKey: string }>
    /** The keyring is this machine's own, for its device-local workspace. */
    local: boolean
    entry: AuthorizedSenderKeyring['entries'][number]
  }>
> {
  const device = await relaySigningKeyPairFromSeed(
    'device',
    input.identity.relaySecrets.signingSeed
  )
  // Only the store of the host serve runs now: an earlier workspace's store stays on disk.
  const workspaceId = input.workspaceId
  let text: string
  try {
    text = readFileSync(
      join(input.dataDir, 'components', 'pi-host', workspaceId, 'relay', 'keyring.json'),
      'utf8'
    )
  } catch {
    throw new RunError('RUN_HOST_KEYRING_MISSING')
  }
  let claimed: AuthorizedSenderKeyring
  try {
    claimed = JSON.parse(text) as AuthorizedSenderKeyring
  } catch {
    throw new RunError('RUN_HOST_KEYRING_INVALID')
  }
  if (claimed.workspaceId !== workspaceId) throw new RunError('RUN_HOST_KEYRING_INVALID')
  if (!claimed.entries?.some?.((candidate) => candidate.senderKeyId === device.keyId))
    throw new RunError('RUN_DEVICE_NOT_APPROVED')
  const { local, ...primary } = await pinnedPrimary(input.store, claimed, device)
  let keyring: AuthorizedSenderKeyring
  try {
    keyring = await verifyAuthorizedSenderKeyring({
      keyring: claimed,
      pinned: primary,
      workspaceId,
    })
  } catch {
    throw new RunError('RUN_HOST_KEYRING_INVALID')
  }
  const own = keyring.entries.find((candidate) => candidate.senderKeyId === device.keyId)!
  if (own.kind !== 'device' || own.revokedAt !== undefined || own.scope === 'content')
    throw new RunError('RUN_DEVICE_NOT_APPROVED')
  return { keyring, primary, local, entry: own }
}

async function pinnedPrimary(
  store: VaultKeyStore,
  keyring: AuthorizedSenderKeyring,
  device: Readonly<{ keyId: string; publicKey: string }>
): Promise<
  Readonly<{ primaryDeviceId: string; keyId: string; publicKey: string; local: boolean }>
> {
  let genesis: ReturnType<typeof keyringGenesis>
  try {
    genesis = keyringGenesis(keyring)
  } catch {
    throw new RunError('RUN_HOST_KEYRING_INVALID')
  }
  // The genesis device this one pinned when it first paired with the workspace (relay-pin.ts).
  const pinned = store.get(PI_DEVICE_SEED_SERVICE, `relay-primary:${keyring.workspaceId}`)
  if (!pinned) {
    if (genesis.signingKeyId === device.keyId)
      return {
        primaryDeviceId: genesis.deviceId,
        keyId: device.keyId,
        publicKey: device.publicKey,
        local: true,
      }
    throw new RunError('RUN_PRIMARY_NOT_PINNED')
  }
  // The keyring supplies a candidate public key, never authority: accept it only when the
  // pairing pin matches both its genesis device and that key. Current pins are SHA-256 digests;
  // file stores may still contain the earlier raw JSON representation. The caller then verifies
  // the keyring's signature chain against this pinned identity.
  const entry = keyring.entries.find(
    (candidate) =>
      candidate.kind === 'device' &&
      candidate.deviceId === genesis.deviceId &&
      candidate.senderKeyId === genesis.signingKeyId &&
      typeof candidate.signingPublicKey === 'string'
  )
  if (!entry || typeof genesis.deviceId !== 'string') throw new RunError('RUN_HOST_KEYRING_INVALID')
  const raw = Buffer.from(JSON.stringify([genesis.deviceId, entry.signingPublicKey]))
  const digest = createHash('sha256').update(raw).digest()
  if (!pinned.equals(digest) && !pinned.equals(raw)) throw new RunError('RUN_HOST_KEYRING_INVALID')
  return {
    primaryDeviceId: genesis.deviceId,
    keyId: await relaySigningKeyId('device', entry.signingPublicKey),
    publicKey: entry.signingPublicKey,
    local: false,
  }
}

/** Opens a session to the host on `hostOrigin` that signs as this machine's device key. */
export async function openRunDeviceSession(
  input: Readonly<{
    dataDir: string
    store: VaultKeyStore
    hostOrigin: string
    /** The Control Plane workspace of the host on `hostOrigin`, as serve recorded it. */
    hostWorkspaceId: string
    fetchImpl?: typeof fetch
    now?: () => Date
  }>
): Promise<RunDeviceSession> {
  let identity: PiDeviceIdentity
  try {
    identity = derivePiDeviceIdentity(loadPiDeviceSeed(input.store))
  } catch {
    throw new RunError('RUN_DEVICE_IDENTITY_UNAVAILABLE')
  }
  const { keyring, primary, local, entry } = await readRunKeyring({
    ...input,
    identity,
    workspaceId: input.hostWorkspaceId,
  })
  const fetchImpl = input.fetchImpl ?? fetch
  const signing = await relaySigningKeyPairFromSeed('device', identity.relaySecrets.signingSeed)
  const encryption = await relayEncryptionKeyPairFromPrivateKey(
    identity.relaySecrets.encryptionPrivateKey
  )
  let record: RelaySessionRecord = {
    key: { keyId: signing.keyId, publicKey: signing.publicKey, privateKey: signing.privateKey },
    encryption,
    primary: { workspaceId: keyring.workspaceId, ...primary, revision: keyring.revision },
  }
  const session = createRelaySession({
    request: () => Promise.reject(new RunError('RUN_SESSION_HAS_NO_REMOTE')),
    workspaceId: keyring.workspaceId,
    ...(input.now ? { now: input.now } : {}),
    store: {
      load: async () => record,
      save: async (next) => {
        record = next
      },
    },
  })
  const post: RelayDeviceOptions['post'] = async (_path, envelope) => {
    try {
      return await fetchImpl(new URL(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, input.hostOrigin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope),
        redirect: 'manual',
      })
    } catch {
      throw new RunError('RUN_HOST_DOWN')
    }
  }
  const deviceId = entry.deviceId!
  const call = createRelayDeviceCall({
    session,
    keyring: () => keyring,
    post,
    workspaceId: keyring.workspaceId,
    runtimeNodeId: deviceId,
    deviceId,
  } satisfies RelayDeviceOptions)
  // What the host takes beyond the base protocol; a host that cannot say supports nothing more.
  const features = await call({ method: 'GET', path: '/v1/device' }).then(
    (answer) =>
      answer.status === 200 ? (answer.body as { features?: unknown } | null)?.features : undefined,
    (error: unknown) => {
      if (error instanceof RunError) throw error
      return undefined
    }
  )
  const contentMode = runContentMode({ features, local })
  const content =
    contentMode === 'workspace'
      ? workspaceRunContent({
          wrapsPath: piSyncWrapsPath(input.dataDir, keyring.workspaceId),
          pinned: primary,
          keyring,
          workspaceId: keyring.workspaceId,
          recipientKeyId: signing.keyId,
          encryptionPrivateKey: identity.relaySecrets.encryptionPrivateKey,
        })
      : localRunContent(identity, keyring.workspaceId)
  return {
    workspaceId: keyring.workspaceId,
    principalId: entry.principalId,
    deviceId,
    contentMode,
    content,
    call,
    lead: createRelayLeadClient({
      call,
      workspaceId: keyring.workspaceId,
      ...(input.now ? { now: () => input.now!().getTime() } : {}),
      content,
    }),
  }
}

/** This machine's own root, bound to the workspace the host serves: the local check. */
export function localRunContent(identity: PiDeviceIdentity, workspaceId: string): RunContent {
  const key = (ckv: number) =>
    deriveContentKey(Buffer.from(identity.contentKeySeed, 'base64url'), workspaceId, ckv)
  return {
    async sealField(messageId, field, plaintext) {
      return sealContent(await key(RUN_CKV), { workspaceId, messageId, field }, plaintext)
    },
    async openField(messageId, field, seal) {
      return openContent(await key(seal.ckv), { workspaceId, messageId, field }, seal)
    },
  }
}

/**
 * The workspace content key, from the wraps a manager of the verified keyring made for this
 * machine, which the host opens too (pi-device/host-content-keys.ts). It seals with the newest
 * version.
 */
export function workspaceRunContent(
  input: Readonly<{
    wrapsPath: string
    pinned: Readonly<{ primaryDeviceId: string; keyId: string; publicKey: string }>
    /** The verified keyring whose managers' wraps count; without it, only the pinned key's. */
    keyring?: AuthorizedSenderKeyring
    workspaceId: string
    recipientKeyId: string
    encryptionPrivateKey: string
  }>
): RunContent {
  const signers = input.keyring
    ? contentKeyWrapSigners(input.keyring, input.pinned)
    : [input.pinned]
  const keys = async (): Promise<ContentKey[]> => {
    let wraps: unknown[] = []
    try {
      const kept = JSON.parse(readFileSync(input.wrapsPath, 'utf8')) as { wraps?: unknown }
      if (Array.isArray(kept.wraps)) wraps = kept.wraps
    } catch {
      // No wraps kept yet.
    }
    const opened: ContentKey[] = []
    for (const wrap of wraps) {
      try {
        opened.push(
          await unwrapContentKey({
            wrap,
            signers,
            workspaceId: input.workspaceId,
            recipientKeyId: input.recipientKeyId,
            encryptionPrivateKey: input.encryptionPrivateKey,
          })
        )
      } catch {
        // Not a manager's wrap for this machine.
      }
    }
    return opened.toSorted((left, right) => right.ckv - left.ckv)
  }
  const binding = (messageId: string, field: string) => ({
    workspaceId: input.workspaceId,
    messageId,
    field,
  })
  return {
    async sealField(messageId, field, plaintext) {
      const newest = (await keys())[0]
      if (!newest) throw new RunError('RUN_CONTENT_KEY_UNAVAILABLE')
      return sealContent(newest, binding(messageId, field), plaintext)
    },
    async openField(messageId, field, seal) {
      const key = (await keys()).find((candidate) => candidate.ckv === seal.ckv)
      if (!key) throw new RunError('RUN_CONTENT_KEY_UNAVAILABLE')
      return openContent(key, binding(messageId, field), seal)
    },
  }
}

/** The error code of the first answer the host refused, if any. */
function refusalCode(answers: readonly Readonly<{ plaintext: string }>[]): string | undefined {
  for (const answer of answers) {
    try {
      const decoded = JSON.parse(Buffer.from(answer.plaintext, 'base64url').toString('utf8')) as {
        status?: unknown
        body?: { error?: { code?: unknown } }
      }
      const code = decoded.body?.error?.code
      if (typeof decoded.status === 'number' && decoded.status >= 300 && typeof code === 'string')
        return code
    } catch {
      // An answer that does not decode carries no code.
    }
  }
  return undefined
}

export type RunOutcome =
  | Readonly<{ state: 'completed'; reply: string; intentId: string }>
  | Readonly<{ state: 'refused'; code: string; intentId: string }>

const SETTLED = new Set(['completed', 'failed', 'cancelled', 'timed_out'])

/**
 * Runs one lead turn on the host and returns its reply, or the code it stopped with. The turn's
 * state is kept here, from the host's own answers, the way the desktop's local agent keeps it.
 */
export async function runLeadTurnOnce(
  input: Readonly<{
    session: Pick<RunDeviceSession, 'workspaceId' | 'principalId' | 'content' | 'lead'>
    prompt: string
    model?: RunModelSelection
    now?: () => Date
    sleep?: (ms: number) => Promise<void>
    /** How long to wait for the turn to settle once it started. */
    timeoutMs?: number
  }>
): Promise<RunOutcome> {
  const now = input.now ?? (() => new Date())
  const sleep = input.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const { session } = input
  const { content } = session
  const messageId = randomUUID()
  const intentId = messageId
  const admittedAt = now().toISOString()
  const requestedModelSelections = input.model ? { lead: input.model } : undefined
  const intent: RelayLeadIntent = {
    schemaVersion: 'pi-lead-intent/v1',
    intentId,
    workspaceId: session.workspaceId,
    projectId: null,
    messageRef: `message:${messageId}`,
    authorityRevision: 1,
    principalRef: session.principalId,
    canonicalActorPrincipalId: session.principalId,
    scopeRef: `adea-cli-run:sha256:${createHash('sha256')
      .update(JSON.stringify([session.workspaceId, messageId, session.principalId]))
      .digest('hex')}`,
    expiresAt: new Date(Date.parse(admittedAt) + RUN_INTENT_LIFETIME_MS).toISOString(),
    sealedPrompt: await content.sealField(messageId, 'prompt', input.prompt),
    profileId: DEVICE_LEAD_PROFILE_PIN.profileId,
    profileVersion: DEVICE_LEAD_PROFILE_PIN.profileVersion,
    profileRevision: 1,
    ...(requestedModelSelections ? { requestedModelSelections } : {}),
    decisionMode: requestedModelSelections ? 'customize' : 'auto',
  }

  let status: ApiLeadTurnStatus = {
    schemaVersion: 'adea-lead-turn/v1',
    intentId,
    messageId,
    state: 'blocked',
    availability: 'available',
  }
  let answerSeal: Readonly<{ ckv: number; nonce: string; ciphertext: string }> | undefined
  /** The host's own code for the last call it refused, which the recorded reason generalizes. */
  let hostRefusal: string | undefined
  const base = `/v1/workspaces/${encodeURIComponent(session.workspaceId)}/lead-turns/${encodeURIComponent(intentId)}`
  // The turn's record lives here: the relay-lead-turn steps read the intent and record each step.
  const request = async <T>(path: string, init: RequestInit): Promise<T> => {
    if (path === `${base}/relay-intent`) return { intent, admittedAt } as T
    if (path === base && init.method === 'GET') return { leadTurn: status } as T
    const step = path.startsWith(`${base}/relay/`) ? path.slice(`${base}/relay/`.length) : undefined
    if (!step || init.method !== 'POST') throw new RunError('RUN_ROUTE_UNKNOWN')
    const { answers } = JSON.parse(String(init.body)) as { answers: never[] }
    hostRefusal = refusalCode(answers) ?? hostRefusal
    status = recordLeadStep(step as never, status, answers, {
      now: () => now().toISOString(),
      publish: (seal) => {
        answerSeal = seal
        return `cli-run:${intentId}`
      },
    })
    return { leadTurn: status } as T
  }
  const turn = createRelayLeadTurn({
    request,
    workspaceId: session.workspaceId,
    lead: session.lead,
    now,
  })
  const refused = (code: string): RunOutcome => ({ state: 'refused', code, intentId })
  const stopped = (current: ApiLeadTurnStatus) =>
    refused(hostRefusal ?? current.reasonCode ?? `TURN_${current.state.toUpperCase()}`)

  try {
    status = (await turn.prepare(intentId)).leadTurn
    if (status.state !== 'prepared') return stopped(status)
    status = (await turn.start(intentId, status)).leadTurn
    const deadline = now().getTime() + (input.timeoutMs ?? RUN_INTENT_LIFETIME_MS)
    while (!SETTLED.has(status.state)) {
      if (status.state === 'blocked' || status.state === 'awaiting_input') return stopped(status)
      if (now().getTime() >= deadline) return refused('RUN_TIMED_OUT')
      await sleep(RUN_POLL_MS)
      status = (await turn.status(intentId, status)).leadTurn
    }
  } catch (error) {
    if (error instanceof RelayLeadError || error instanceof RunError) return refused(error.code)
    throw error
  }
  if (status.state !== 'completed') return stopped(status)
  if (!answerSeal) return refused('RUN_REPLY_MISSING')
  return {
    state: 'completed',
    reply: await content.openField(messageId, 'answer', answerSeal),
    intentId,
  }
}
