// Verifies a Cortana add-on release before anything of it lands on disk (ADR 0019): the signed
// manifest must carry a release key this app trusts, pass the structural checks Cortana itself
// applies (cortana.addon.v1, `direct_local` only, managed under addons/cortana, never required),
// and name the exact SHA-256 of the artifact beside it. The manifest digest is computed the way
// Cortana computes it (compact JSON in the manifest's field order), so the record the host writes
// is the record Cortana reads back.
import { createHash, createPublicKey, verify } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'

export const CORTANA_ADD_ON_ENTRY_ID = 'adea.addon.cortana'
export const CORTANA_ADD_ON_CONTRACT_VERSION = 'cortana.addon.v1'
export const CORTANA_ADD_ON_DATA_LOCATION = 'addons/cortana'
const PROVIDER_CONTRACT_VERSION = 'cortana.provider.v1'
const CONTEXT_CONTRACT_VERSION = 'cortana.context.v1'
const MEMORY_PROPOSAL_CONTRACT_VERSION = 'cortana.memory-proposal.v1'

/** Every permission the add-on can ask for, in Cortana's own order. */
export const CORTANA_ADD_ON_PERMISSIONS = [
  'context-read',
  'memory-propose',
  'memory-write-approved',
  'loopback-service',
  'supervised-process',
  'connector-egress',
] as const
export type CortanaAddOnPermission = (typeof CORTANA_ADD_ON_PERMISSIONS)[number]

export type CortanaAddOnManifest = Readonly<{
  contract_version: string
  entry_id: string
  product: string
  version: string
  artifact_digest: string
  provider_contract_version: string
  context_contract_version: string
  memory_proposal_contract_version: string
  requested_permissions: readonly CortanaAddOnPermission[]
  transports: readonly string[]
  install_kind: string
  data_location: string
  required: boolean
}>

type SignedCortanaManifest = Readonly<{
  manifest: CortanaAddOnManifest
  key_id: string
  /** Base64 Ed25519 signature over the ASCII hex manifest digest. */
  signature: string
}>

/** A release key this app trusts: an id and the raw 32-byte Ed25519 public key, base64. */
export type CortanaReleaseKey = Readonly<{ keyId: string; publicKey: string }>

/**
 * The release keys compiled into this app: Cortana's `cortana-addon-2026` key, as published in
 * Cortana's packaging/app-library/signing-key.json. It must equal workspace-ui's
 * `cortanaAddOnTrustedKey` (a test checks both).
 */
export const CORTANA_RELEASE_KEYS: readonly CortanaReleaseKey[] = Object.freeze([
  Object.freeze({
    keyId: 'cortana-addon-2026',
    publicKey: 'Wd+mPODqfIrxsHco29Ib1rmR02xKvvMnhmPEOdesHXU=',
  }),
])

export type CortanaArtifactRefusal =
  | 'manifest_invalid'
  | 'transport_not_local'
  | 'incompatible'
  | 'untrusted_key'
  | 'signature_invalid'
  | 'artifact_unreadable'
  | 'artifact_mismatch'

export type VerifiedCortanaArtifact = Readonly<{
  signed: SignedCortanaManifest
  /** The manifest digest Cortana records as `manifest_digest`. */
  digest: string
}>

const MANIFEST_KEYS = [
  'contract_version',
  'entry_id',
  'product',
  'version',
  'artifact_digest',
  'provider_contract_version',
  'context_contract_version',
  'memory_proposal_contract_version',
  'requested_permissions',
  'transports',
  'install_kind',
  'data_location',
  'required',
] as const
const SHA256_HEX = /^[0-9a-f]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value)
  return present.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** Strict decode of the signed manifest file: unknown or missing fields are refused. */
function decodeSignedCortanaManifest(raw: unknown): SignedCortanaManifest | null {
  if (!isRecord(raw) || !exactKeys(raw, ['manifest', 'key_id', 'signature'])) return null
  const manifest = raw.manifest
  if (!isRecord(manifest) || !exactKeys(manifest, MANIFEST_KEYS)) return null
  for (const key of MANIFEST_KEYS) {
    if (key === 'requested_permissions' || key === 'transports' || key === 'required') continue
    if (typeof manifest[key] !== 'string') return null
  }
  if (!isStringArray(manifest.requested_permissions) || !isStringArray(manifest.transports))
    return null
  if (
    !manifest.requested_permissions.every((permission) =>
      (CORTANA_ADD_ON_PERMISSIONS as readonly string[]).includes(permission)
    )
  )
    return null
  if (typeof manifest.required !== 'boolean') return null
  if (typeof raw.key_id !== 'string' || typeof raw.signature !== 'string') return null
  const ordered = Object.fromEntries(MANIFEST_KEYS.map((key) => [key, manifest[key]]))
  return {
    manifest: ordered as unknown as CortanaAddOnManifest,
    key_id: raw.key_id,
    signature: raw.signature,
  }
}

/** Cortana's `AddonManifest::digest`: SHA-256 hex of the compact JSON in field order. */
export function cortanaManifestDigest(manifest: CortanaAddOnManifest): string {
  const ordered = Object.fromEntries(MANIFEST_KEYS.map((key) => [key, manifest[key]]))
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex')
}

function structuralRefusal(manifest: CortanaAddOnManifest): CortanaArtifactRefusal | null {
  const permissions = manifest.requested_permissions
  const structural =
    manifest.contract_version === CORTANA_ADD_ON_CONTRACT_VERSION &&
    manifest.entry_id === CORTANA_ADD_ON_ENTRY_ID &&
    manifest.product === 'Cortana' &&
    manifest.data_location === CORTANA_ADD_ON_DATA_LOCATION &&
    !manifest.required &&
    manifest.install_kind === 'managed-data-dir' &&
    SHA256_HEX.test(manifest.artifact_digest) &&
    manifest.version.trim().length > 0 &&
    manifest.version.length <= 64 &&
    permissions.length > 0 &&
    new Set(permissions).size === permissions.length
  if (!structural) return 'manifest_invalid'
  if (manifest.transports.length !== 1 || manifest.transports[0] !== 'direct_local')
    return 'transport_not_local'
  if (
    manifest.provider_contract_version !== PROVIDER_CONTRACT_VERSION ||
    manifest.context_contract_version !== CONTEXT_CONTRACT_VERSION ||
    manifest.memory_proposal_contract_version !== MEMORY_PROPOSAL_CONTRACT_VERSION
  )
    return 'incompatible'
  return null
}

function signatureValid(signed: SignedCortanaManifest, key: CortanaReleaseKey, digest: string) {
  try {
    const raw = Buffer.from(key.publicKey, 'base64')
    if (raw.length !== 32) return false
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
      format: 'jwk',
    })
    const signature = Buffer.from(signed.signature, 'base64')
    return signature.length === 64 && verify(null, Buffer.from(digest), publicKey, signature)
  } catch {
    return false
  }
}

// Digests by path, with the file identity they were taken at. The installed executable is
// re-verified before every spawn and supervisor restart, on activation, update and uninstall; the
// hash of a large binary on the event loop is redone only when the file may have changed. Any
// write or attribute change moves ctime, which no process can set back.
const fileDigests = new Map<string, Readonly<{ identity: string; digest: string }>>()

function descriptorIdentity(file: number): string {
  const stat = fstatSync(file, { bigint: true })
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

export function sha256File(path: string): string | null {
  try {
    const file = openSync(path, 'r')
    try {
      const identity = descriptorIdentity(file)
      const known = fileDigests.get(path)
      if (known?.identity === identity) return known.digest
      const hash = createHash('sha256')
      const buffer = Buffer.allocUnsafe(64 * 1024)
      let size: number
      while ((size = readSync(file, buffer, 0, buffer.length, null)) > 0)
        hash.update(buffer.subarray(0, size))
      const digest = hash.digest('hex')
      // Only kept when the file did not change while it was read.
      if (descriptorIdentity(file) === identity) fileDigests.set(path, { identity, digest })
      else fileDigests.delete(path)
      return digest
    } finally {
      closeSync(file)
    }
  } catch {
    fileDigests.delete(path)
    return null
  }
}

/**
 * Verifies the signed manifest alone: its shape, the local-only and contract pins, a trusted
 * release key and the signature. This is what the install consent list is read from.
 */
export function verifyCortanaManifest(
  signedManifest: unknown,
  trustedKeys: readonly CortanaReleaseKey[] = CORTANA_RELEASE_KEYS
): { ok: true; verified: VerifiedCortanaArtifact } | { ok: false; code: CortanaArtifactRefusal } {
  const signed = decodeSignedCortanaManifest(signedManifest)
  if (!signed) return { ok: false, code: 'manifest_invalid' }
  const refusal = structuralRefusal(signed.manifest)
  if (refusal) return { ok: false, code: refusal }
  const key = trustedKeys.find((candidate) => candidate.keyId === signed.key_id)
  if (!key) return { ok: false, code: 'untrusted_key' }
  const digest = cortanaManifestDigest(signed.manifest)
  if (!signatureValid(signed, key, digest)) return { ok: false, code: 'signature_invalid' }
  return { ok: true, verified: { signed, digest } }
}

/**
 * Verifies the signed manifest and the artifact it names. Nothing is installed from a release
 * that fails any step; the refusal names the step.
 */
export function verifyCortanaArtifact(
  input: Readonly<{
    signedManifest: unknown
    artifactPath: string
    trustedKeys?: readonly CortanaReleaseKey[]
  }>
): { ok: true; verified: VerifiedCortanaArtifact } | { ok: false; code: CortanaArtifactRefusal } {
  const manifest = verifyCortanaManifest(input.signedManifest, input.trustedKeys)
  if (!manifest.ok) return manifest
  const artifactDigest = sha256File(input.artifactPath)
  if (artifactDigest === null) return { ok: false, code: 'artifact_unreadable' }
  if (artifactDigest !== manifest.verified.signed.manifest.artifact_digest)
    return { ok: false, code: 'artifact_mismatch' }
  return manifest
}
