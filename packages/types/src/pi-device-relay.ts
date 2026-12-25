/**
 * The Pi device relay: how a user's browser, phone or other device reaches the Pi host running on
 * one of the user's machines.
 *
 * The machine dials out to Adea over one WebSocket, so nothing on the user's network is exposed.
 * Adea forwards sealed envelopes and the manager-signed sender keyring down that socket,
 * and the machine returns sealed results. Adea reads only routing fields, keeps no copy of a frame,
 * and neither side logs a frame's body.
 */

/** Audience of the machine's connect assertion, signed with its runtime node signing key. */
export const PI_DEVICE_RELAY_AUDIENCE = 'adea-pi-relay'

/** The worker route a machine opens its relay socket on. */
export const PI_DEVICE_RELAY_CONNECT_PATH = '/api/v1/pi-relay/connect'
/**
 * Sent with `1` when a machine opens its next socket while the last one still works: the relay then
 * lets the last one finish the requests it already carried. Without it the last one ends at once.
 */
export const PI_DEVICE_RELAY_HANDOVER_HEADER = 'x-adea-relay-handover'

/**
 * End-to-end relay (device relay v2). A browser, phone or another of the user's devices seals each
 * command to the target machine's own key and signs it; the machine verifies, opens and answers it
 * with a result only the sender can open. Adea forwards the envelope text and the managers'
 * signed sender keyring unchanged and reads only the routing fields: it cannot read, forge, replay
 * or redirect a command. The Pi host serves both at these loopback paths.
 */
export const PI_DEVICE_RELAY_HOST_ENVELOPES_PATH = '/v1/relay/envelopes'
export const PI_DEVICE_RELAY_HOST_KEYRING_PATH = '/v1/relay/keyring'

/** Largest envelope or keyring text a frame carries: a 1 MiB sealed payload in base64url, plus header. */
export const PI_DEVICE_RELAY_MAX_ENVELOPE = 1_441_792

/** How long Adea waits for the machine to answer one request. */
export const PI_DEVICE_RELAY_TIMEOUT_MS = 10_000
/**
 * How long it waits when the session says the command takes long (`?wait=long`): a commit that runs
 * hooks, a new worktree, an agent's start. Under the minute a session waits for any answer.
 */
export const PI_DEVICE_RELAY_LONG_TIMEOUT_MS = 50_000

/** An opaque sealed command for the machine's Pi host. */
export type PiDeviceRelayEnvelopeFrame = Readonly<{
  type: 'envelope'
  id: string
  envelope: string
}>

/** The newest sender keyring a manager device signed, for the machine's Pi host to verify. */
export type PiDeviceRelayKeyringFrame = Readonly<{ type: 'keyring'; id: string; keyring: string }>

export type PiDeviceRelayFrame = PiDeviceRelayEnvelopeFrame | PiDeviceRelayKeyringFrame

export type PiDeviceRelayResponse = Readonly<{
  type: 'response'
  id: string
  status: number
  body: string
}>

const ID = /^[A-Za-z0-9_-]{16,64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether the value has every key listed, any of the optional ones, and nothing else. */
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  optional: readonly string[] = []
): boolean {
  const actual = Object.keys(value)
  return (
    keys.every((key) => actual.includes(key)) &&
    actual.every((key) => keys.includes(key) || optional.includes(key))
  )
}

/** Parses any frame Adea sends a machine, or returns null for anything outside the surface. */
export function parsePiDeviceRelayFrame(text: unknown): PiDeviceRelayFrame | null {
  const value = parseFrame(text)
  if (!value) return null
  const field = value.type === 'envelope' ? 'envelope' : value.type === 'keyring' ? 'keyring' : null
  if (
    !field ||
    !exactKeys(value, ['type', 'id', field]) ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value[field] !== 'string' ||
    value[field].length > PI_DEVICE_RELAY_MAX_ENVELOPE
  )
    return null
  return field === 'envelope'
    ? { type: 'envelope', id: value.id, envelope: value[field] }
    : { type: 'keyring', id: value.id, keyring: value[field] }
}

/** Parses a response frame, or returns null for anything outside the relay's surface. */
export function parsePiDeviceRelayResponse(text: unknown): PiDeviceRelayResponse | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(value, ['type', 'id', 'status', 'body']) ||
    value.type !== 'response' ||
    typeof value.id !== 'string' ||
    !ID.test(value.id) ||
    typeof value.status !== 'number' ||
    !Number.isInteger(value.status) ||
    value.status < 200 ||
    value.status > 599 ||
    typeof value.body !== 'string' ||
    value.body.length > PI_DEVICE_RELAY_MAX_ENVELOPE
  )
    return null
  return { type: 'response', id: value.id, status: value.status, body: value.body }
}

function parseFrame(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length > PI_DEVICE_RELAY_MAX_ENVELOPE + 16_384) return null
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/**
 * The first release that reads a version 2 sender keyring (several managers, chained to the
 * previous revision). A manager switches the keyring from version 1 only once every live machine
 * Adea lists runs this release or newer, so no machine is cut off from its keyring.
 */
export const KEYRING_V2_MINIMUM_SOFTWARE_VERSION = '0.146.0'

/**
 * The first release that reads a key limited to its own person's machines (the keyring scope
 * `own`, adea-ai/adea#503). An older release refuses the whole keyring that holds one, so a
 * manager signs the first only once every live machine runs this release or newer.
 */
export const KEYRING_OWN_SCOPE_MINIMUM_SOFTWARE_VERSION = '0.172.0'

/**
 * The first release that opens sealed names: conversation titles, task text and artifact names
 * (`SEALED_TEXT_PREFIX`). An older one is shown a placeholder and could not run a sealed task, so a
 * workspace seals its names only once every live machine runs this release or newer.
 */
export const SEALED_NAMES_MINIMUM_SOFTWARE_VERSION = '0.173.0'

/**
 * What a relay key may do. `commands`: run work on any machine of the workspace. `own`: run work
 * only on machines its own person paired; on a machine's key, take work only from that person.
 * `content`: read history only.
 */
export type RelayKeyAccess = 'commands' | 'own' | 'content'

/** The access a signed keyring entry's scope gives. */
export function relayKeyAccess(scope: 'content' | 'own' | undefined): RelayKeyAccess {
  return scope ?? 'commands'
}

/** How long a session's approval request waits for a manager device. */
export const PI_RELAY_SESSION_APPROVAL_TTL_MS = 10 * 60_000

/** Approval requests the relay holds for one workspace at a time. */
export const PI_RELAY_SESSION_APPROVAL_LIMIT = 16

/** Of those, how many one person's sessions and machines may hold, so nobody else is crowded out. */
export const PI_RELAY_SESSION_APPROVAL_PERSON_LIMIT = 4

/** The code of the refusal (HTTP 429) a person gets while that many of their own requests wait. */
export const RELAY_APPROVALS_PERSON_LIMIT_CODE = 'RELAY_APPROVALS_PERSON_LIMIT'

/**
 * A signed-in session, or another of the member's machines, asking the workspace's manager devices
 * to add its relay signing key to the sender keyring. Adea stamps the principal and the times; the
 * session supplies a label, its signing key, and the X25519 key the managers wrap the workspace
 * content key to, signed with the signing key so the relay cannot swap it. The relay holds it until
 * a manager answers (the first answer wins) or it expires, and nothing in it is secret.
 */
export type PiRelaySessionApproval = Readonly<{
  requestId: string
  principalId: string
  label: string
  signingPublicKey: string
  encryptionPublicKey: string
  encryptionKeySignature: string
  /** Set when another of the member's machines asks, as its runtime node reference. */
  deviceId?: string
  denialSignature?: string
  requestedAt: string
  expiresAt: string
}>

/** A raw Ed25519 public key, base64url without padding. */
const RAW_PUBLIC_KEY = /^[A-Za-z0-9_-]{43}$/
/** A raw Ed25519 signature, base64url without padding. */
const RAW_SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const ENCRYPTION_KEY_CONTEXT = 'adea-relay-session-encryption-key-v1'

type PiRelaySessionApprovalRequest = Readonly<{
  label: string
  signingPublicKey: string
  encryptionPublicKey: string
  encryptionKeySignature: string
  deviceId?: string
}>

/** A machine's runtime node reference, as the keyring names it. */
const DEVICE_ID = /^[A-Za-z0-9_.:-]{1,128}$/

/**
 * What a session signs with its signing key to vouch for its encryption key. The approving manager
 * device checks it against the signing key whose fingerprint its person compared.
 */
export function piRelayEncryptionKeySigningInput(
  signingPublicKey: string,
  encryptionPublicKey: string
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    `${ENCRYPTION_KEY_CONTEXT}\n${signingPublicKey}\n${encryptionPublicKey}`
  )
}
const REQUEST_ID = /^[0-9a-f]{32}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/

/** Parses what a session sends to ask for approval, or returns null. */
export function parsePiRelaySessionApprovalRequest(
  text: unknown
): PiRelaySessionApprovalRequest | null {
  const value = parseFrame(text)
  if (
    !value ||
    !exactKeys(
      value,
      ['label', 'signingPublicKey', 'encryptionPublicKey', 'encryptionKeySignature'],
      ['deviceId']
    ) ||
    typeof value.label !== 'string' ||
    value.label.trim().length < 1 ||
    value.label.length > 64 ||
    [...value.label].some((character) => character < ' ' || character === '\u007f') ||
    typeof value.signingPublicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(value.signingPublicKey) ||
    typeof value.encryptionPublicKey !== 'string' ||
    !RAW_PUBLIC_KEY.test(value.encryptionPublicKey) ||
    typeof value.encryptionKeySignature !== 'string' ||
    !RAW_SIGNATURE.test(value.encryptionKeySignature) ||
    (value.deviceId !== undefined &&
      (typeof value.deviceId !== 'string' || !DEVICE_ID.test(value.deviceId)))
  )
    return null
  return {
    label: value.label.trim(),
    signingPublicKey: value.signingPublicKey,
    encryptionPublicKey: value.encryptionPublicKey,
    encryptionKeySignature: value.encryptionKeySignature,
    ...(typeof value.deviceId === 'string' ? { deviceId: value.deviceId } : {}),
  }
}

/** Parses one stored approval request, or returns null. */
export function parsePiRelaySessionApproval(value: unknown): PiRelaySessionApproval | null {
  if (
    !isRecord(value) ||
    !exactKeys(
      value,
      [
        'requestId',
        'principalId',
        'label',
        'signingPublicKey',
        'encryptionPublicKey',
        'encryptionKeySignature',
        'requestedAt',
        'expiresAt',
      ],
      ['deviceId', 'denialSignature']
    ) ||
    (value.denialSignature !== undefined &&
      (typeof value.deviceId !== 'string' ||
        !isPiRelayDeviceDenialSignature(value.denialSignature))) ||
    typeof value.requestId !== 'string' ||
    !REQUEST_ID.test(value.requestId) ||
    typeof value.principalId !== 'string' ||
    !USER_PRINCIPAL.test(value.principalId) ||
    typeof value.requestedAt !== 'string' ||
    !Number.isFinite(Date.parse(value.requestedAt)) ||
    typeof value.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(value.expiresAt))
  )
    return null
  const request = parsePiRelaySessionApprovalRequest(
    JSON.stringify({
      label: value.label,
      signingPublicKey: value.signingPublicKey,
      encryptionPublicKey: value.encryptionPublicKey,
      encryptionKeySignature: value.encryptionKeySignature,
      ...(value.deviceId === undefined ? {} : { deviceId: value.deviceId }),
    })
  )
  if (!request || request.label !== value.label) return null
  return {
    requestId: value.requestId,
    principalId: value.principalId,
    ...request,
    ...(typeof value.denialSignature === 'string'
      ? { denialSignature: value.denialSignature }
      : {}),
    requestedAt: value.requestedAt,
    expiresAt: value.expiresAt,
  }
}

/** Only a denial signed by a manager device of the keyring names an explicit decision. */
export function isPiRelayDeviceDenialSignature(value: unknown): value is string {
  return typeof value === 'string' && RAW_SIGNATURE.test(value)
}

export function piRelayDeviceDenialSigningInput(
  workspaceId: string,
  approval: Pick<
    PiRelaySessionApproval,
    'requestId' | 'principalId' | 'deviceId' | 'signingPublicKey'
  >
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      'adea-relay-device-denial-v1',
      workspaceId,
      approval.requestId,
      approval.principalId,
      approval.deviceId,
      approval.signingPublicKey,
    ])
  )
}

function decodePiRelayKeyBytes(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0)
  )
}

/**
 * Whether a manager device of the workspace's keyring signed this denial. `managerSigningPublicKeys`
 * are the managers of a keyring the caller verified (one key, for a keyring with a single signer).
 */
export async function verifyPiRelayDeviceDenial(
  workspaceId: string,
  approval: PiRelaySessionApproval,
  managerSigningPublicKeys: string | readonly string[]
): Promise<boolean> {
  const keys =
    typeof managerSigningPublicKeys === 'string'
      ? [managerSigningPublicKeys]
      : managerSigningPublicKeys
  if (!approval.deviceId || !isPiRelayDeviceDenialSignature(approval.denialSignature)) return false
  for (const publicKey of keys) {
    if (!RAW_PUBLIC_KEY.test(publicKey)) continue
    try {
      const key = await crypto.subtle.importKey(
        'raw',
        decodePiRelayKeyBytes(publicKey),
        'Ed25519',
        false,
        ['verify']
      )
      if (
        await crypto.subtle.verify(
          'Ed25519',
          key,
          decodePiRelayKeyBytes(approval.denialSignature),
          piRelayDeviceDenialSigningInput(workspaceId, approval)
        )
      )
        return true
    } catch {
      // Not this key; try the next manager's.
    }
  }
  return false
}

/**
 * A device that can approve a waiting machine or session, as `GET relay/keyring?approvers=1` names
 * it. `online` and `lastSeenAt` say whether it can answer now; an older Adea leaves both out.
 */
export type PiRelayApprover = Readonly<{
  deviceId: string
  name: string
  online?: boolean
  lastSeenAt?: string
}>

/** Parses `{ approvers: [...] }`; anything malformed is left out. */
export function parsePiRelayApprovers(value: unknown): PiRelayApprover[] {
  const list = isRecord(value) && Array.isArray(value.approvers) ? value.approvers : []
  return list.flatMap((entry: unknown) =>
    isRecord(entry) &&
    typeof entry.deviceId === 'string' &&
    DEVICE_ID.test(entry.deviceId) &&
    typeof entry.name === 'string' &&
    entry.name.length > 0 &&
    entry.name.length <= 128
      ? [
          {
            deviceId: entry.deviceId,
            name: entry.name,
            ...(typeof entry.online === 'boolean' ? { online: entry.online } : {}),
            ...(typeof entry.lastSeenAt === 'string' &&
            Number.isFinite(Date.parse(entry.lastSeenAt))
              ? { lastSeenAt: entry.lastSeenAt }
              : {}),
          },
        ]
      : []
  )
}

/** "7 h ago", "3 d ago": how long ago a device was last seen, for the waiting machine's line. */
export function piRelaySeenAgo(lastSeenAt: string, now: number = Date.now()): string | undefined {
  const at = Date.parse(lastSeenAt)
  if (!Number.isFinite(at)) return undefined
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return `${Math.floor(hours / 24)} d ago`
}

/**
 * How a waiting machine or session names where to approve it: "Approve it on any of: MacBook Pro,
 * omarchy". Only the approvers online now are named when any is. When every one is known to be
 * offline it says so, and points at the recovery key (`recovery`: what to say about it, or false
 * where none can be used, as in a browser session). Falls back to "on another of your devices"
 * before the names are known.
 */
export function piRelayApproversLine(
  approvers: readonly PiRelayApprover[],
  options: Readonly<{ now?: number; recovery?: string | false }> = {}
): string {
  if (approvers.length === 0) return 'Approve it on another of your machines.'
  const online = approvers.filter((approver) => approver.online !== false)
  if (online.length === 0) {
    const recovery =
      options.recovery === false ? '' : ` ${options.recovery ?? 'Or use your recovery key.'}`
    if (approvers.length === 1) {
      const only = approvers[0]!
      const seen = only.lastSeenAt ? piRelaySeenAgo(only.lastSeenAt, options.now) : undefined
      return `${only.name} is offline${seen ? ` (seen ${seen})` : ''}. Open ADEA there to approve it.${recovery}`
    }
    return `${approvers.map((approver) => approver.name).join(', ')} are offline. Open ADEA on one of them to approve it.${recovery}`
  }
  if (online.length === 1) return `Approve it on ${online[0]!.name}.`
  return `Approve it on any of: ${online.map((approver) => approver.name).join(', ')}.`
}

/** Whether every approver is known to be offline, so only a recovery key can approve now. */
export function piRelayApproversOffline(approvers: readonly PiRelayApprover[]): boolean {
  return approvers.length > 0 && approvers.every((approver) => approver.online === false)
}

/**
 * The recovery key: a manager of the workspace keyring that lives only as a code the owner saved.
 * It is listed as a device whose id starts with this prefix and is never a paired machine, so it
 * never shows as one, never counts as outdated and is never offered as a manager.
 */
export const PI_RELAY_RECOVERY_DEVICE_PREFIX = 'recovery-key.'

export function isPiRelayRecoveryDeviceId(deviceId: string | undefined): boolean {
  return deviceId !== undefined && deviceId.startsWith(PI_RELAY_RECOVERY_DEVICE_PREFIX)
}

/** Bytes of randomness in a recovery key: 160 bits, 32 Crockford base32 characters. */
export const PI_RELAY_RECOVERY_KEY_BYTES = 20

/** `XXXX-XXXX-…`: eight groups of four Crockford base32 characters. */
export function formatPiRelayRecoveryKey(bytes: Uint8Array): string {
  if (bytes.byteLength !== PI_RELAY_RECOVERY_KEY_BYTES)
    throw new Error('PI_RELAY_RECOVERY_KEY_INVALID')
  let bits = 0
  let buffer = 0
  let text = ''
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += FINGERPRINT_ALPHABET[(buffer >> bits) & 31]
    }
  }
  return text.match(/.{4}/g)!.join('-')
}

/**
 * The bytes of a recovery key as a person typed it: case, spaces and dashes do not matter, and the
 * letters Crockford base32 leaves out read as the digits they look like (O as 0, I and L as 1).
 * Null when it is not one.
 */
export function parsePiRelayRecoveryKey(text: string): Uint8Array<ArrayBuffer> | null {
  const cleaned = text
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replaceAll('O', '0')
    .replace(/[IL]/g, '1')
  if (cleaned.length !== (PI_RELAY_RECOVERY_KEY_BYTES * 8) / 5) return null
  const bytes = new Uint8Array(PI_RELAY_RECOVERY_KEY_BYTES)
  let bits = 0
  let buffer = 0
  let index = 0
  for (const character of cleaned) {
    const value = FINGERPRINT_ALPHABET.indexOf(character)
    if (value < 0) return null
    buffer = ((buffer << 5) | value) & 0xffff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[index++] = (buffer >> bits) & 0xff
    }
  }
  return bytes
}

const FINGERPRINT_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * The fingerprint a person compares between the session and the approving device before approving:
 * 80 bits of the key's SHA-256, as four groups of four Crockford base32 characters. Adea sees the
 * key, so the fingerprint is long enough that it cannot find another key that shows the same one.
 */
export async function piRelayKeyFingerprint(signingPublicKey: string): Promise<string> {
  if (!RAW_PUBLIC_KEY.test(signingPublicKey)) throw new Error('PI_RELAY_KEY_INVALID')
  const raw = Uint8Array.from(
    atob(signingPublicKey.replaceAll('-', '+').replaceAll('_', '/') + '='),
    (character) => character.charCodeAt(0)
  )
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', raw))
  let bits = 0
  let buffer = 0
  let text = ''
  for (const byte of digest.subarray(0, 10)) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += FINGERPRINT_ALPHABET[(buffer >> bits) & 31]
    }
  }
  return text.match(/.{4}/g)!.join('-')
}

/** Content-key versions the relay keeps for each recipient, newest first. */
export const PI_RELAY_CONTENT_KEY_VERSIONS = 8

/** One wrap of a workspace content key version, as the relay routes it. */
export type PiRelayContentKeyWrap = Readonly<{
  recipientKeyId: string
  ckv: number
  wrap: Readonly<Record<string, unknown>>
}>

const SENDER_KEY_ID = /^(?:spk|dpk)_[a-f0-9]{32}$/

/**
 * Parses the wraps the manager devices publish, `{ wraps: [...] }`, reading only the routing
 * fields: the workspace, the key version and the recipient. Each wrap is HPKE-sealed to its
 * recipient and signed by a manager device, so the relay stores it as it came.
 */
export function parsePiRelayContentKeyWraps(
  text: unknown,
  workspaceId: string
): PiRelayContentKeyWrap[] | null {
  const value = parseFrame(text)
  if (!value || !exactKeys(value, ['wraps']) || !Array.isArray(value.wraps)) return null
  if (value.wraps.length < 1 || value.wraps.length > 256) return null
  const parsed: PiRelayContentKeyWrap[] = []
  for (const wrap of value.wraps) {
    if (
      !isRecord(wrap) ||
      wrap.wrapVersion !== 1 ||
      wrap.workspaceId !== workspaceId ||
      !Number.isSafeInteger(wrap.ckv) ||
      (wrap.ckv as number) < 1 ||
      typeof wrap.recipientKeyId !== 'string' ||
      !SENDER_KEY_ID.test(wrap.recipientKeyId)
    )
      return null
    parsed.push({ recipientKeyId: wrap.recipientKeyId, ckv: wrap.ckv as number, wrap })
  }
  return parsed
}

/** Whether a value names a sender key, as a recipient of content-key wraps. */
export function isPiRelaySenderKeyId(value: unknown): value is string {
  return typeof value === 'string' && SENDER_KEY_ID.test(value)
}

/**
 * Offline machines. When a session asks for it, the relay keeps a sealed command for a machine
 * that is not connected and delivers it, in order, when that machine reconnects. It holds at most
 * this many envelopes and bytes per machine, and drops each at its own `expiresAt`, which may be at
 * most 15 minutes away. Nothing is ever moved to another machine.
 */
export const PI_DEVICE_RELAY_QUEUE_LIMIT = 32
export const PI_DEVICE_RELAY_QUEUE_BYTES = 1_048_576
export const PI_DEVICE_RELAY_QUEUE_MAX_LIFETIME_MS = 15 * 60_000

/**
 * How long a session may take to hand an admitted turn's intent to its machine, and how long the
 * machine may take to admit it: as long as the relay keeps a command for an offline machine, so a
 * turn queued at admission can still prepare when the machine comes back. It bounds only that
 * wait. The machine counts the turn's execution deadline (5 min) from when it admits the intent.
 * It stays within the protocol's `MAX_RELAY_INTENT_LIFETIME_MS` (rgp `device-relay`), which bounds
 * every Adea sender; api-client's `relay-intent-lifetime` test checks it.
 */
export const PI_DEVICE_RELAY_INTENT_LIFETIME_MS = PI_DEVICE_RELAY_QUEUE_MAX_LIFETIME_MS

/** How long the machine's sealed answer to a queued command waits for its session to collect it. */
export const PI_DEVICE_RELAY_RESULT_TTL_MS = 24 * 60 * 60_000

/** Whether one of the workspace's machines holds its relay socket now, and when it last did. */
export type PiDeviceRelayPresence = Readonly<{
  deviceId: string
  online: boolean
  /** When the machine last connected or disconnected; null when the relay has never seen it. */
  lastSeenAt: string | null
}>

const RELAY_DEVICE_ID = /^rnr_[0-9A-HJKMNP-TV-Z]{26}$/

/** Parses the relay's presence list, or returns null for anything outside the surface. */
export function parsePiDeviceRelayPresence(value: unknown): PiDeviceRelayPresence[] | null {
  if (!isRecord(value) || !Array.isArray(value.machines) || value.machines.length > 256) return null
  const machines: PiDeviceRelayPresence[] = []
  for (const machine of value.machines) {
    if (
      !isRecord(machine) ||
      !exactKeys(machine, ['deviceId', 'online', 'lastSeenAt']) ||
      typeof machine.deviceId !== 'string' ||
      !RELAY_DEVICE_ID.test(machine.deviceId) ||
      typeof machine.online !== 'boolean' ||
      (machine.lastSeenAt !== null &&
        (typeof machine.lastSeenAt !== 'string' ||
          !Number.isFinite(Date.parse(machine.lastSeenAt))))
    )
      return null
    machines.push({
      deviceId: machine.deviceId,
      online: machine.online,
      lastSeenAt: machine.lastSeenAt,
    })
  }
  return machines
}

/** What the relay says about a queued command: still waiting for its machine, or answered. */
export type PiDeviceRelayQueuedResult =
  | Readonly<{ state: 'queued'; deviceId: string; expiresAt: string }>
  | Readonly<{ state: 'answered'; deviceId: string; status: number; body: string }>

/**
 * Which of the workspace's machines runs Octy (Settings › Octy, "Runs on"). One machine runs
 * every durable agent of the workspace, so there is one Octy, one history and one spend cap; the
 * others are places Octy and the person start work, through their control grants. `host` is that
 * machine's relay device id, `off` when Octy runs nowhere, or null before anyone chose, which means
 * the workspace's first machine (the keyring's genesis device). The relay keeps it per workspace;
 * every session checks the machine against the keyring it trusts before routing a turn there, so a
 * relay that lied could only name another of the person's own approved machines.
 */
export type PiDeviceOctyHost = Readonly<{
  host: string | 'off' | null
  /** When the choice was last changed; null when never. */
  updatedAt: string | null
}>

/** A machine id, `off`, or null: what a session may store as the workspace's Octy host. */
export function isPiDeviceOctyHostChoice(value: unknown): value is string | 'off' | null {
  return (
    value === null || value === 'off' || (typeof value === 'string' && RELAY_DEVICE_ID.test(value))
  )
}

/** Parses the relay's Octy host answer, or returns null for anything outside the surface. */
export function parsePiDeviceOctyHost(value: unknown): PiDeviceOctyHost | null {
  if (!isRecord(value) || !exactKeys(value, ['host', 'updatedAt'])) return null
  if (!isPiDeviceOctyHostChoice(value.host)) return null
  if (
    value.updatedAt !== null &&
    (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt)))
  )
    return null
  return { host: value.host, updatedAt: value.updatedAt }
}

/**
 * Whether one agent's unattended work is on or paused for the whole workspace (adea#442). Each
 * machine's agent host keeps its own hold; this is the one every machine follows, so a pause made
 * on one computer also holds the queued tasks and schedules of the others. The relay keeps it per
 * agent, and `revision` counts its changes: 0 means nobody has paused or resumed it yet.
 */
export type PiDeviceBackgroundHold = Readonly<{
  state: 'running' | 'paused'
  revision: number
  /** When it last changed; null when never. */
  changedAt: string | null
}>

const AGENT_REF = /^[A-Za-z0-9_-]{1,128}$/
const isRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** An agent as the background-work routes name it: its Adea id. */
export function isBackgroundAgentRef(value: unknown): value is string {
  return typeof value === 'string' && AGENT_REF.test(value)
}

/** One pause or resume, decided against the revision the person saw; null when malformed. */
export function parsePiDeviceBackgroundChange(
  value: unknown
): Readonly<{ agentId: string; state: 'running' | 'paused'; expectedRevision: number }> | null {
  if (!isRecord(value) || !exactKeys(value, ['agentId', 'state', 'expectedRevision'])) return null
  const { agentId, state, expectedRevision } = value
  if (!isBackgroundAgentRef(agentId) || !isRevision(expectedRevision)) return null
  if (state !== 'running' && state !== 'paused') return null
  return { agentId, state, expectedRevision }
}

/** Parses the relay's background-work answer, or returns null for anything outside the surface. */
export function parsePiDeviceBackgroundHold(value: unknown): PiDeviceBackgroundHold | null {
  if (!isRecord(value) || !exactKeys(value, ['state', 'revision', 'changedAt'])) return null
  const { state, revision, changedAt } = value
  if ((state !== 'running' && state !== 'paused') || !isRevision(revision)) return null
  if (
    changedAt !== null &&
    (typeof changedAt !== 'string' || !Number.isFinite(Date.parse(changedAt)))
  )
    return null
  return { state, revision, changedAt }
}
