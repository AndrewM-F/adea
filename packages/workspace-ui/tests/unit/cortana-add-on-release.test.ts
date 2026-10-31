import { expect, test } from 'bun:test'
import {
  CORTANA_ADD_ON_ENTRY_ID,
  cortanaAddOnCompatibility,
  cortanaAddOnManifestDigest,
  cortanaAddOnTrustedKey,
  trustedFirstPartyAddOns,
  verifyCortanaAddOn,
  type CortanaAddOnManifest,
} from '../../src/cortana-add-on'

const base64 = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')

const artifact = new TextEncoder().encode('cortana runtime')

const manifest = (overrides: Partial<CortanaAddOnManifest> = {}): CortanaAddOnManifest => ({
  contract_version: 'cortana.addon.v1',
  entry_id: CORTANA_ADD_ON_ENTRY_ID,
  product: 'Cortana',
  version: '1.2.3',
  artifact_digest: 'a'.repeat(64),
  provider_contract_version: 'cortana.provider.v1',
  context_contract_version: 'cortana.context.v1',
  memory_proposal_contract_version: 'cortana.memory-proposal.v1',
  requested_permissions: [
    ...trustedFirstPartyAddOns[CORTANA_ADD_ON_ENTRY_ID]!.requestedPermissions,
  ],
  transports: ['direct_local'],
  install_kind: 'managed-data-dir',
  data_location: 'addons/cortana',
  required: false,
  ...overrides,
})

/** A release key made for this test only. */
async function throwawayKey() {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair
  return {
    privateKey: pair.privateKey,
    trust: {
      keyId: 'cortana-addon-2026',
      publicKey: base64(await crypto.subtle.exportKey('raw', pair.publicKey)),
    },
  }
}

async function sign(
  value: CortanaAddOnManifest,
  privateKey: CryptoKey,
  keyId = 'cortana-addon-2026'
) {
  const digest = new TextEncoder().encode(await cortanaAddOnManifestDigest(value))
  return {
    manifest: value,
    key_id: keyId,
    signature: base64(await crypto.subtle.sign('Ed25519', privateKey, digest)),
  }
}

test('the manifest digest matches the vector Cortana pins', async () => {
  // crates/core/src/addon.rs manifest_digest_is_sha256_of_the_field_ordered_json
  expect(await cortanaAddOnManifestDigest(manifest())).toBe(
    '6d358d00cb51d046e1918783a7af249071db1be8051b62c0622ee1c0be8f71c5'
  )
  const reordered = Object.fromEntries(
    Object.entries(manifest()).toReversed()
  ) as CortanaAddOnManifest
  expect(await cortanaAddOnManifestDigest(reordered)).toBe(
    await cortanaAddOnManifestDigest(manifest())
  )
})

test('a manifest signed by the trusted key installs only with its artifact', async () => {
  const { privateKey, trust } = await throwawayKey()
  const signed = await sign(manifest({ artifact_digest: await sha256(artifact) }), privateKey)
  const verified = await verifyCortanaAddOn(JSON.parse(JSON.stringify(signed)), artifact, trust)
  expect(verified).toMatchObject({ status: 'verified', manifest: { version: '1.2.3' } })

  const tampered = new TextEncoder().encode('cortana runtimf')
  expect(await verifyCortanaAddOn(signed, tampered, trust)).toEqual({
    status: 'refused',
    reason: 'integrity-failure',
  })
})

test('the shipped trust set has the release key id and refuses everything until its key is published', async () => {
  expect(cortanaAddOnTrustedKey.keyId).toBe('cortana-addon-2026')
  expect(Object.isFrozen(cortanaAddOnTrustedKey)).toBe(true)
  const { privateKey } = await throwawayKey()
  const selfSigned = await sign(manifest({ artifact_digest: await sha256(artifact) }), privateKey)
  const result = await verifyCortanaAddOn(selfSigned, artifact)
  if (cortanaAddOnTrustedKey.publicKey === '')
    expect(result).toEqual({ status: 'refused', reason: 'untrusted-key' })
  else expect(result).toEqual({ status: 'refused', reason: 'signature-invalid' })
})

test('a wrong key, an unknown key id, or a malformed trusted key never verifies', async () => {
  const { privateKey, trust } = await throwawayKey()
  const other = await throwawayKey()
  const digest = await sha256(artifact)
  const foreign = await sign(manifest({ artifact_digest: digest }), other.privateKey)
  expect(await verifyCortanaAddOn(foreign, artifact, trust)).toEqual({
    status: 'refused',
    reason: 'signature-invalid',
  })
  const renamed = await sign(manifest({ artifact_digest: digest }), privateKey, 'someone-else')
  expect(await verifyCortanaAddOn(renamed, artifact, trust)).toEqual({
    status: 'refused',
    reason: 'untrusted-key',
  })
  const good = await sign(manifest({ artifact_digest: digest }), privateKey)
  for (const publicKey of ['', 'AAAA', 'not base64!', base64(new Uint8Array(33))])
    expect(await verifyCortanaAddOn(good, artifact, { ...trust, publicKey })).toEqual({
      status: 'refused',
      reason: 'untrusted-key',
    })
  expect(
    await verifyCortanaAddOn({ ...good, signature: good.signature.slice(4) }, artifact, trust)
  ).toEqual({ status: 'refused', reason: 'signature-invalid' })
  const edited = { ...good, manifest: { ...good.manifest, version: '9.9.9' } }
  expect(await verifyCortanaAddOn(edited, artifact, trust)).toEqual({
    status: 'refused',
    reason: 'signature-invalid',
  })
})

test('the compatibility pins and the manifest shape gate before any key is consulted', async () => {
  expect(cortanaAddOnCompatibility).toEqual({
    product: 'Cortana',
    addOnContractVersion: 'cortana.addon.v1',
    providerContractVersion: 'cortana.provider.v1',
    contextContractVersion: 'cortana.context.v1',
    memoryProposalContractVersion: 'cortana.memory-proposal.v1',
  })
  const { privateKey, trust } = await throwawayKey()
  const digest = await sha256(artifact)
  for (const overrides of [
    { memory_proposal_contract_version: 'cortana.memory-proposal.v2' },
    { contract_version: 'cortana.addon.v2' },
    { provider_contract_version: 'cortana.provider.v0' },
  ])
    expect(
      await verifyCortanaAddOn(
        await sign(manifest({ ...overrides, artifact_digest: digest }), privateKey),
        artifact,
        trust
      )
    ).toEqual({ status: 'refused', reason: 'incompatible' })
  for (const overrides of [
    { transports: ['direct_local', 'remote_broker'] },
    { required: true },
    { data_location: '../../etc' },
    { requested_permissions: ['context-read'] },
    { product: 'Other' },
    { artifact_digest: 'A'.repeat(64) },
  ] as Partial<CortanaAddOnManifest>[])
    expect(
      await verifyCortanaAddOn(await sign(manifest(overrides), privateKey), artifact, trust)
    ).toEqual({ status: 'refused', reason: 'manifest-invalid' })
  const extra = await sign(manifest({ artifact_digest: digest }), privateKey)
  expect(
    await verifyCortanaAddOn(
      { ...extra, manifest: { ...extra.manifest, extra: 1 } },
      artifact,
      trust
    )
  ).toEqual({ status: 'refused', reason: 'manifest-invalid' })
  expect(await verifyCortanaAddOn({ ...extra, unsigned: true }, artifact, trust)).toEqual({
    status: 'refused',
    reason: 'manifest-invalid',
  })
})
