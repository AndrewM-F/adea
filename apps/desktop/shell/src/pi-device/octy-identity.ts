// Octy's own signing identity (adea#313). Octy, the workspace's durable agent, runs on one machine
// (Settings › Octy › Runs on), but it is a controller of its own: another machine grants or refuses
// it apart from the machine that runs it. So Octy signs its Dev requests with a key of its own, and
// the machine it asks keeps Octy's grant under `octy:<workspace>` (control-grants.ts `octyPeerId`).
//
// The key lives on the machine that runs Octy, one per workspace, made from 32 random bytes and kept
// in one file sealed with a key from the device seed (identity.ts `deriveOctyIdentityKey`), like
// the other device secrets: a copied data directory opens nothing. It never leaves the machine.
//
// When Runs on moves, the new machine makes its own key; nothing is copied between machines. Grants
// stay valid because they name the workspace, not the key. What ties a key to Octy is a certificate
// the running machine's device key signs (the key the workspace keyring already lists), and the
// machine asked accepts it only from the machine the workspace names as Octy's now (octy-gate.ts),
// so a machine Octy moved away from can no longer act as Octy.
//
// Every signature is the relay protocol's Ed25519 (`signRelayBytes`, `verifyRelayBytes`) over a
// JSON array that names its purpose, so neither signature can be read as any other.
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  encodeBase64Url,
  relaySigningKeyPairFromSeed,
  sha256,
  signRelayBytes,
  verifyRelayBytes,
  type AuthorizedSenderKey,
  type RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { PeerDevOctyAssertion } from '../../../../../packages/types/src/peer-dev'
import { writeFileDurably } from '../durable-file'
import { openJson, sealJson } from './sealed-json'

const CERT_PURPOSE = 'adea-octy-key/1'
const REQUEST_PURPOSE = 'adea-octy-request/1'
const FILE_VERSION = 1
const MAX_WORKSPACES = 64
const SEED = /^[A-Za-z0-9_-]{43}$/
const WORKSPACE = /^[A-Za-z0-9_:-]{1,128}$/

/** Where the machine that runs Octy keeps its keys. */
export function octyIdentityPath(dataDir: string): string {
  return join(dataDir, 'components', 'machines', 'octy-identity.json')
}

export class OctyIdentityError extends Error {
  constructor(readonly code: 'OCTY_IDENTITY_UNREADABLE' | 'OCTY_IDENTITY_FULL') {
    super(code)
    this.name = 'OctyIdentityError'
  }
}

type Stored = Readonly<{ v: 1; keys: Readonly<Record<string, string>> }>

function isStored(value: unknown): value is Stored {
  const file = value as { v?: unknown; keys?: unknown } | null
  if (file?.v !== FILE_VERSION || typeof file.keys !== 'object' || file.keys === null) return false
  const entries = Object.entries(file.keys as Record<string, unknown>)
  return (
    entries.length <= MAX_WORKSPACES &&
    entries.every(([workspace, seed]) => WORKSPACE.test(workspace) && SEED.test(String(seed)))
  )
}

export type OctyIdentityStore = ReturnType<typeof createOctyIdentityStore>

/**
 * Octy's keys on this machine, one per workspace. A file that does not open is refused, never
 * replaced, so a damaged file is noticed rather than quietly swapping Octy's key.
 */
export function createOctyIdentityStore(
  options: Readonly<{
    path: string
    /** The 32-byte sealing key (identity.ts `deriveOctyIdentityKey`). */
    key: () => Buffer
  }>
) {
  const read = (): Stored => {
    let text: string
    try {
      text = readFileSync(options.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: 1, keys: {} }
      throw new OctyIdentityError('OCTY_IDENTITY_UNREADABLE')
    }
    let value: unknown
    try {
      value = openJson(options.key(), text)
    } catch {
      throw new OctyIdentityError('OCTY_IDENTITY_UNREADABLE')
    }
    if (!isStored(value)) throw new OctyIdentityError('OCTY_IDENTITY_UNREADABLE')
    return value
  }
  return {
    /** Octy's signing key for the workspace on this machine, made on first use. */
    async signer(workspaceId: string): Promise<RelaySigningKeyPair> {
      if (!WORKSPACE.test(workspaceId)) throw new Error('OCTY_WORKSPACE_INVALID')
      const stored = read()
      let seed = stored.keys[workspaceId]
      if (!seed) {
        if (Object.keys(stored.keys).length >= MAX_WORKSPACES)
          throw new OctyIdentityError('OCTY_IDENTITY_FULL')
        seed = encodeBase64Url(new Uint8Array(randomBytes(32)))
        writeFileDurably(
          options.path,
          sealJson(options.key(), {
            v: FILE_VERSION,
            keys: { ...stored.keys, [workspaceId]: seed },
          }),
          { mode: 0o600, directoryMode: 0o700 }
        )
      }
      return relaySigningKeyPairFromSeed('session', seed)
    },
    /** Forgets the workspace's key, for when this machine stops running Octy there. */
    forget(workspaceId: string): void {
      const stored = read()
      if (!(workspaceId in stored.keys)) return
      const { [workspaceId]: _dropped, ...keys } = stored.keys
      writeFileDurably(options.path, sealJson(options.key(), { v: FILE_VERSION, keys }), {
        mode: 0o600,
        directoryMode: 0o700,
      })
    },
  }
}

const bytes = (value: readonly string[]) => new TextEncoder().encode(JSON.stringify(value))

const certBytes = (input: Readonly<{ workspaceId: string; deviceId: string; key: string }>) =>
  bytes([CERT_PURPOSE, input.workspaceId, input.deviceId, input.key])

async function requestBytes(
  input: Readonly<{ workspaceId: string; commandId: string; request: unknown }>
) {
  const digest = await sha256(new TextEncoder().encode(JSON.stringify(input.request)))
  return bytes([REQUEST_PURPOSE, input.workspaceId, input.commandId, digest])
}

/**
 * The machine that runs Octy vouches for Octy's key: its device key signs the key, the workspace
 * the relay names (`workspaceId`, as envelopes carry it) and its own device id.
 */
export async function certifyOctyKey(
  input: Readonly<{
    workspaceId: string
    deviceId: string
    octyPublicKey: string
    device: RelaySigningKeyPair
  }>
): Promise<string> {
  return signRelayBytes(
    input.device.privateKey,
    certBytes({
      workspaceId: input.workspaceId,
      deviceId: input.deviceId,
      key: input.octyPublicKey,
    })
  )
}

/**
 * Octy's assertion for one Dev request (PEER_DEV_OCTY_RELAY_SCHEMA_VERSION): its key, the
 * certificate, and its signature over the workspace, the envelope's command id and the request, so
 * it cannot be moved onto another envelope or another request.
 */
export async function signOctyDevRequest(
  input: Readonly<{
    workspaceId: string
    commandId: string
    request: unknown
    octy: RelaySigningKeyPair
    cert: string
  }>
): Promise<PeerDevOctyAssertion> {
  return {
    v: 1,
    key: input.octy.publicKey,
    cert: input.cert,
    sig: await signRelayBytes(input.octy.privateKey, await requestBytes(input)),
  }
}

/**
 * Whether an assertion is Octy's for this request, vouched for by the machine that sealed the
 * envelope (`sender`, a device the keyring lists). Whether that machine runs Octy now is the gate's
 * question (octy-gate.ts).
 */
export async function verifyOctyDevRequest(
  input: Readonly<{
    assertion: PeerDevOctyAssertion
    workspaceId: string
    commandId: string
    request: unknown
    sender: Pick<AuthorizedSenderKey, 'kind' | 'deviceId' | 'signingPublicKey'>
  }>
): Promise<boolean> {
  if (input.sender.kind !== 'device' || !input.sender.deviceId) return false
  const vouched = await verifyRelayBytes(
    input.sender.signingPublicKey,
    input.assertion.cert,
    certBytes({
      workspaceId: input.workspaceId,
      deviceId: input.sender.deviceId,
      key: input.assertion.key,
    })
  )
  if (!vouched) return false
  return verifyRelayBytes(input.assertion.key, input.assertion.sig, await requestBytes(input))
}
