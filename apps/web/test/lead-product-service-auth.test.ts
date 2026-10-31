import { expect, test } from 'bun:test'
import { ServiceCredentialClaimsSchema } from '@adea-ai/contracts'
import {
  createLeadProductServiceVerifier,
  runtimeNodeServiceIssuer,
  runtimeNodeServiceTrust,
} from '../src/server/lead-product-service-auth'

const workspaceId = `wsp_${'0'.repeat(26)}`
const otherWorkspaceId = `wsp_${'1'.repeat(26)}`
const principalId = 'svc_pi-lead-product'
const at = Date.parse('2026-10-08T12:00:00.000Z')
const issuer = 'https://cp-fixture.invalid'
const keyId = 'synthetic-fixture-key'
const audience = 'adea-lead-product'

function base64url(value: string | Uint8Array) {
  return Buffer.from(value).toString('base64url')
}

function request(token: string) {
  return new Request('https://adea-fixture.invalid/internal/lead-product', {
    headers: { Authorization: `Bearer ${token}` },
  })
}

async function fixture() {
  // Generated in-memory test keys only; no operator configuration is changed.
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const trust = {
    issuer,
    keyId,
    publicJwk,
    principalId,
    workspaceIds: [workspaceId],
    revokedCredentialIds: [] as string[],
  }
  const claims = ServiceCredentialClaimsSchema.parse({
    audience,
    credentialId: 'synthetic-fixture-credential',
    credentialKind: 'service',
    expiresAt: new Date(at + 300_000).toISOString(),
    issuedAt: new Date(at).toISOString(),
    issuer,
    keyId,
    principalId,
    projectIds: [],
    scopes: ['execution:read'],
    workspaceIds: [workspaceId],
  })
  // The trust the key currently carries; null once it is retired or revoked.
  const state: { trust: typeof trust | null } = { trust }
  const resolve = async (kid: string) => (state.trust?.keyId === kid ? state.trust : null)
  const verify = createLeadProductServiceVerifier(resolve, audience, () => at)
  async function signed(
    payload: unknown = claims,
    header: unknown = { alg: 'EdDSA', typ: 'JWT', kid: keyId }
  ) {
    const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`
    const signature = await crypto.subtle.sign(
      'Ed25519',
      pair.privateKey,
      new TextEncoder().encode(input)
    )
    return `${input}.${base64url(new Uint8Array(signature))}`
  }
  return { pair, trust, claims, state, resolve, verify, signed, request }
}

test('accepts a cryptographically signed exact-workspace service credential using the actual CP claim grammar', async () => {
  const f = await fixture()
  expect(await f.verify(f.request(await f.signed()), workspaceId, principalId)).toBe(true)
})

test('revocation, key rotation, trust removal and workspace access changes apply to the same verifier on the next call', async () => {
  const f = await fixture()
  const token = await f.signed()
  expect(await f.verify(f.request(token), workspaceId, principalId)).toBe(true)
  for (const changed of [
    { ...f.trust, revokedCredentialIds: [f.claims.credentialId] },
    { ...f.trust, keyId: 'rotated-key' },
    { ...f.trust, workspaceIds: [otherWorkspaceId] },
    { ...f.trust, issuer: 'https://other-issuer.invalid' },
  ]) {
    f.state.trust = changed
    expect(await f.verify(f.request(token), workspaceId, principalId)).toBe(false)
  }
  f.state.trust = null
  expect(await f.verify(f.request(token), workspaceId, principalId)).toBe(false)
})

test('signature forgery and a same-kid replacement public key are denied', async () => {
  const f = await fixture()
  const token = await f.signed()
  const segments = token.split('.')
  segments[1] = base64url(JSON.stringify({ ...f.claims, credentialId: 'forged' }))
  expect(await f.verify(f.request(segments.join('.')), workspaceId, principalId)).toBe(false)
  const replacement = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  f.state.trust = {
    ...f.trust,
    publicJwk: await crypto.subtle.exportKey('jwk', replacement.publicKey),
  }
  expect(await f.verify(f.request(token), workspaceId, principalId)).toBe(false)
})

test('user/browser/provider credentials and wrong audience, issuer, principal or workspace cannot read the product', async () => {
  const f = await fixture()
  for (const change of [
    { credentialKind: 'browser_session' },
    { credentialKind: 'provider' },
    { credentialKind: 'runtime_device' },
    { principalId: 'user:fixture' },
    { principalId: 'svc_other' },
    { audience: 'control-plane' },
    { issuer: 'https://other.invalid' },
    { workspaceIds: [otherWorkspaceId] },
    { workspaceIds: [workspaceId, otherWorkspaceId] },
    { projectIds: [`prj_${'0'.repeat(26)}`] },
    { scopes: ['execution:cancel'] },
  ])
    expect(
      await f.verify(
        f.request(await f.signed({ ...f.claims, ...change })),
        workspaceId,
        principalId
      )
    ).toBe(false)
  expect(await f.verify(f.request(await f.signed()), workspaceId, 'svc_other')).toBe(false)
  expect(await f.verify(f.request(await f.signed()), otherWorkspaceId, principalId)).toBe(false)
})

test('expiry and issuance windows are exact and the maximum lifetime is five minutes', async () => {
  const f = await fixture()
  for (const change of [
    { issuedAt: new Date(at + 1).toISOString() },
    { expiresAt: new Date(at).toISOString() },
    { expiresAt: new Date(at + 300_001).toISOString() },
    { issuedAt: new Date(at - 300_000).toISOString(), expiresAt: new Date(at + 1).toISOString() },
    { issuedAt: 'invalid' },
  ])
    expect(
      await f.verify(
        f.request(await f.signed({ ...f.claims, ...change })),
        workspaceId,
        principalId
      )
    ).toBe(false)
  const expired = createLeadProductServiceVerifier(f.resolve, audience, () => at + 300_000)
  expect(await expired(f.request(await f.signed()), workspaceId, principalId)).toBe(false)
  const invalidClock = createLeadProductServiceVerifier(f.resolve, audience, () => Number.NaN)
  expect(await invalidClock(f.request(await f.signed()), workspaceId, principalId)).toBe(false)
})

test('JWT header is exactly EdDSA JWT with a matching kid and no key or URL overrides', async () => {
  const f = await fixture()
  for (const header of [
    { alg: 'HS256', typ: 'JWT', kid: keyId },
    { alg: 'EdDSA', typ: 'jwt', kid: keyId },
    { alg: 'EdDSA', typ: 'JWT', kid: 'other' },
    { alg: 'EdDSA', typ: 'JWT', kid: keyId, jku: 'https://attacker.invalid/keys' },
    { alg: 'EdDSA', typ: 'JWT', kid: keyId, jwk: f.trust.publicJwk },
    { alg: 'EdDSA', typ: 'JWT', kid: keyId, x5u: 'https://attacker.invalid/cert' },
    { alg: 'EdDSA', typ: 'JWT', kid: keyId, crit: ['b64'], b64: false },
  ])
    expect(
      await f.verify(f.request(await f.signed(f.claims, header)), workspaceId, principalId)
    ).toBe(false)
})

test('noncanonical base64url, padded tokens, extra segments and oversize credentials are denied', async () => {
  const f = await fixture()
  const token = await f.signed()
  const [header, payload, signature] = token.split('.') as [string, string, string]
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const alternateSignature =
    signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)!) + 1]
  expect(Buffer.from(alternateSignature, 'base64url')).toEqual(Buffer.from(signature, 'base64url'))
  for (const malformed of [
    `${header}.${payload}.${alternateSignature}`,
    `${header}.${payload}.${signature}=`,
    `${token}.extra`,
    `${header}.${payload}`,
    `${header}..${signature}`,
    'a'.repeat(16_384),
  ])
    expect(await f.verify(f.request(malformed), workspaceId, principalId)).toBe(false)
})

test('missing or browser authorization has no static bearer or cookie fallback', async () => {
  const f = await fixture()
  for (const candidateRequest of [
    new Request('https://fixture.invalid'),
    new Request('https://fixture.invalid', {
      headers: { Cookie: 'session=synthetic-browser-session' },
    }),
    new Request('https://fixture.invalid', {
      headers: { Authorization: 'Bearer synthetic-static-token' },
    }),
    new Request('https://fixture.invalid', {
      headers: { Authorization: `Basic ${await f.signed()}` },
    }),
  ])
    expect(await f.verify(candidateRequest, workspaceId, principalId)).toBe(false)
})

test('unknown claim fields and malformed claim arrays are not silently stripped by the CP schema', async () => {
  const f = await fixture()
  for (const change of [
    { credentialRef: 'secret-reference' },
    { workspaceIds: [workspaceId, workspaceId] },
    { scopes: ['execution:read', 'execution:read'] },
    { projectIds: undefined },
    { expiresAt: undefined },
  ])
    expect(
      await f.verify(
        f.request(await f.signed({ ...f.claims, ...change })),
        workspaceId,
        principalId
      )
    ).toBe(false)
})

test('revocation and expiry are rechecked after asynchronous signature verification', async () => {
  const f = await fixture()
  let reads = 0
  const revokedAfterFirstRead = async () =>
    ++reads === 1 ? f.trust : { ...f.trust, revokedCredentialIds: [f.claims.credentialId] }
  expect(
    await createLeadProductServiceVerifier(revokedAfterFirstRead, audience, () => at)(
      f.request(await f.signed()),
      workspaceId,
      principalId
    )
  ).toBe(false)
  let clockReads = 0
  const movingClock = () => (++clockReads === 1 ? at : at + 300_000)
  expect(
    await createLeadProductServiceVerifier(f.resolve, audience, movingClock)(
      f.request(await f.signed()),
      workspaceId,
      principalId
    )
  ).toBe(false)
})

test('the trust a key carries bounds its workspaces, principal and issuer', async () => {
  const f = await fixture()
  const token = await f.signed()
  for (const change of [
    { workspaceIds: [] },
    { workspaceIds: [otherWorkspaceId] },
    { principalId: 'svc_other' },
    { issuer: 'https://other-issuer.invalid' },
  ]) {
    f.state.trust = { ...f.trust, ...change }
    expect(await f.verify(f.request(token), workspaceId, principalId)).toBe(false)
  }
})

test('each internal route accepts only its own audience from the same trusted service', async () => {
  const f = await fixture()
  const scopeVerifier = createLeadProductServiceVerifier(
    f.resolve,
    'adea-execution-scope',
    () => at
  )
  const productToken = await f.signed()
  const scopeToken = await f.signed({ ...f.claims, audience: 'adea-execution-scope' })
  expect(await scopeVerifier(f.request(scopeToken), workspaceId, principalId)).toBe(true)
  expect(await scopeVerifier(f.request(productToken), workspaceId, principalId)).toBe(false)
  expect(await f.verify(f.request(scopeToken), workspaceId, principalId)).toBe(false)
})

test('a paired machine reads only its own workspace with its current signing key', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicKey = (await crypto.subtle.exportKey('jwk', pair.publicKey)).x!
  const nodeKeyId = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
  const runtimeNodeRefId = `rnr_${'2'.repeat(26)}`
  const nodes = new Map([
    [nodeKeyId, { publicKey, runtimeNodeRefId, controlPlaneWorkspaceId: workspaceId }],
  ])
  const reads: string[] = []
  const verify = createLeadProductServiceVerifier(
    runtimeNodeServiceTrust(async (lookup) => {
      reads.push(lookup)
      return nodes.get(lookup) ?? null
    }),
    audience,
    () => at
  )
  const machine = 'svc_agent-hq'
  async function signed(overrides: Record<string, unknown> = {}, kid = nodeKeyId) {
    const claims = ServiceCredentialClaimsSchema.parse({
      audience,
      credentialId: 'synthetic-node-credential',
      credentialKind: 'service',
      expiresAt: new Date(at + 300_000).toISOString(),
      issuedAt: new Date(at).toISOString(),
      issuer: runtimeNodeServiceIssuer(runtimeNodeRefId),
      keyId: kid,
      principalId: machine,
      projectIds: [],
      scopes: ['execution:read'],
      workspaceIds: [workspaceId],
      ...overrides,
    })
    const input = `${base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid }))}.${base64url(JSON.stringify(claims))}`
    const signature = await crypto.subtle.sign(
      'Ed25519',
      pair.privateKey,
      new TextEncoder().encode(input)
    )
    return `${input}.${base64url(new Uint8Array(signature))}`
  }

  expect(await verify(request(await signed()), workspaceId, machine)).toBe(true)
  // The key is looked up again after the signature verifies.
  expect(reads).toEqual([nodeKeyId, nodeKeyId])
  // Another workspace, another principal, another node's issuer or an unknown key are refused.
  expect(
    await verify(
      request(await signed({ workspaceIds: [otherWorkspaceId] })),
      otherWorkspaceId,
      machine
    )
  ).toBe(false)
  expect(
    await verify(request(await signed({ principalId: principalId })), workspaceId, principalId)
  ).toBe(false)
  expect(
    await verify(
      request(await signed({ issuer: runtimeNodeServiceIssuer(`rnr_${'3'.repeat(26)}`) })),
      workspaceId,
      machine
    )
  ).toBe(false)
  expect(
    await verify(
      request(
        await signed(
          { keyId: '00000000-0000-4000-8000-000000000000' },
          '00000000-0000-4000-8000-000000000000'
        )
      ),
      workspaceId,
      machine
    )
  ).toBe(false)
  // A different key registered under the same id does not verify this signature.
  const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  nodes.set(nodeKeyId, {
    publicKey: (await crypto.subtle.exportKey('jwk', other.publicKey)).x!,
    runtimeNodeRefId,
    controlPlaneWorkspaceId: workspaceId,
  })
  expect(await verify(request(await signed()), workspaceId, machine)).toBe(false)
  // Revoking the node (the read answers nothing) ends access on the next call.
  nodes.set(nodeKeyId, { publicKey, runtimeNodeRefId, controlPlaneWorkspaceId: workspaceId })
  expect(await verify(request(await signed()), workspaceId, machine)).toBe(true)
  nodes.delete(nodeKeyId)
  expect(await verify(request(await signed()), workspaceId, machine)).toBe(false)
})

test('a machine revoked while its signature is being verified is denied', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const publicKey = (await crypto.subtle.exportKey('jwk', pair.publicKey)).x!
  const nodeKeyId = '6f1c2f9e-5d4b-4c3a-9b8a-7f6e5d4c3b2a'
  const runtimeNodeRefId = `rnr_${'2'.repeat(26)}`
  let calls = 0
  const verify = createLeadProductServiceVerifier(
    runtimeNodeServiceTrust(async () =>
      calls++ === 0 ? { publicKey, runtimeNodeRefId, controlPlaneWorkspaceId: workspaceId } : null
    ),
    audience,
    () => at
  )
  const claims = {
    audience,
    credentialId: 'synthetic-node-credential',
    credentialKind: 'service',
    expiresAt: new Date(at + 300_000).toISOString(),
    issuedAt: new Date(at).toISOString(),
    issuer: runtimeNodeServiceIssuer(runtimeNodeRefId),
    keyId: nodeKeyId,
    principalId: 'svc_agent-hq',
    projectIds: [],
    scopes: ['execution:read'],
    workspaceIds: [workspaceId],
  }
  const input = `${base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: nodeKeyId }))}.${base64url(JSON.stringify(claims))}`
  const signature = await crypto.subtle.sign(
    'Ed25519',
    pair.privateKey,
    new TextEncoder().encode(input)
  )
  const token = `${input}.${base64url(new Uint8Array(signature))}`
  expect(await verify(request(token), workspaceId, 'svc_agent-hq')).toBe(false)
  expect(calls).toBe(2)
})
