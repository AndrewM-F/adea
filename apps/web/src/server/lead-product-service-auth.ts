import {
  ServiceCredentialClaimsSchema,
  type ServiceCredentialClaims,
} from '@adea-ai/contracts/service-credential'
import { CONTROL_PLANE_SERVICE_PRINCIPAL_ID } from './control-plane-credential'
import { runtimeNodeServiceIssuer } from './runtime-node-service-issuer'
import { Effect } from 'effect'
import { runEffectPromise, settledStep } from './effect/promise-boundary'

export { runtimeNodeServiceIssuer }

export type LeadProductServiceVerifier = (
  request: Request,
  workspaceId: string,
  principalId: string
) => Promise<boolean>
type LeadProductServicePublicJwk = Readonly<{
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
  alg?: 'EdDSA' | 'Ed25519'
  kid?: string
  use?: 'sig'
  key_ops?: readonly ['verify']
  ext?: boolean
}>

/** The public trust one signing key carries; no credentials or grants are created here. */
type LeadProductServiceTrust = Readonly<{
  issuer: string
  keyId: string
  publicJwk: LeadProductServicePublicJwk
  principalId: string
  workspaceIds: readonly string[]
  revokedCredentialIds: readonly string[]
}>

const lifetimeMs = 300_000
const maxTokenLength = 8_192
const claimKeys = [
  'audience',
  'credentialId',
  'credentialKind',
  'expiresAt',
  'issuedAt',
  'issuer',
  'keyId',
  'principalId',
  'projectIds',
  'scopes',
  'workspaceIds',
] as const

/** Resolves the trust a key id carries, or null for an unknown, retired or revoked key. */
export type LeadProductServiceTrustResolver = (
  keyId: string
) => Promise<LeadProductServiceTrust | null>

/** Fresh trust/revocation and time checks surround asynchronous verification. */
export function createLeadProductServiceVerifierEffect(
  /** A paired machine's key, for the Pi host running on that machine (`runtimeNodeServiceTrust`). */
  trustFor: LeadProductServiceTrustResolver,
  /** Each route accepts only its own audience. */
  expectedAudience: string,
  now: () => number = Date.now
): (...args: Parameters<LeadProductServiceVerifier>) => Effect.Effect<boolean> {
  return (request, workspaceId, principalId) =>
    Effect.gen(function* () {
      const authorization = request.headers.get('authorization')
      if (!authorization || authorization.length > maxTokenLength + 7) return false
      const bearer = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
        authorization
      )
      if (!bearer) return false
      const token = bearer[1]!
      if (token.length > maxTokenLength) return false
      const [encodedHeader, encodedClaims, encodedSignature] = token.split('.') as [
        string,
        string,
        string,
      ]
      const header = decodedJson(encodedHeader, 1_024)
      const rawClaims = decodedJson(encodedClaims, 6_144)
      const signature = decodeCanonical(encodedSignature, 86)
      if (
        !header ||
        !exactKeys(header, ['alg', 'typ', 'kid']) ||
        header.alg !== 'EdDSA' ||
        header.typ !== 'JWT' ||
        typeof header.kid !== 'string' ||
        !rawClaims ||
        !exactKeys(rawClaims, claimKeys) ||
        !signature ||
        signature.byteLength !== 64
      )
        return false
      const parsed = ServiceCredentialClaimsSchema.safeParse(rawClaims)
      if (!parsed.success) return false
      const keyId = header.kid
      const trust = yield* settledStep(() => trustFor(keyId))
      if (
        !trust ||
        trust.keyId !== keyId ||
        !authorized(parsed.data, trust, workspaceId, principalId, now(), expectedAudience)
      )
        return false
      const key = yield* settledStep(() =>
        crypto.subtle.importKey(
          'jwk',
          { kty: 'OKP', crv: 'Ed25519', x: trust.publicJwk.x },
          'Ed25519',
          false,
          ['verify']
        )
      )
      const valid = yield* settledStep(() =>
        crypto.subtle.verify(
          'Ed25519',
          key,
          signature,
          new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`)
        )
      )
      if (!valid) return false
      const currentTrust = yield* settledStep(() => trustFor(keyId))
      return Boolean(
        currentTrust &&
        currentTrust.publicJwk.x === trust.publicJwk.x &&
        authorized(parsed.data, currentTrust, workspaceId, principalId, now(), expectedAudience)
      )
      // Configuration, parsing and cryptographic failures are denials; interruption stays interruption.
    }).pipe(Effect.catchDefect(() => Effect.succeed(false)))
}

export function createLeadProductServiceVerifier(
  ...args: Parameters<typeof createLeadProductServiceVerifierEffect>
): LeadProductServiceVerifier {
  const verify = createLeadProductServiceVerifierEffect(...args)
  return (...input) => runEffectPromise(verify(...input))
}

/**
 * The trust a paired machine's current signing key carries: the Pi host on that machine reading
 * the one workspace the machine is paired to. The key id is the node key's id and the issuer names
 * the node. A revoked node or a retired key resolves to nothing.
 */
export function runtimeNodeServiceTrust(
  read: (keyId: string) => Promise<Readonly<{
    publicKey: string
    runtimeNodeRefId: string
    controlPlaneWorkspaceId: string
  }> | null>
): LeadProductServiceTrustResolver {
  return async (keyId) => {
    const node = await read(keyId)
    if (!node || decodeCanonical(node.publicKey, 43)?.byteLength !== 32) return null
    return {
      issuer: runtimeNodeServiceIssuer(node.runtimeNodeRefId),
      keyId,
      publicJwk: { kty: 'OKP', crv: 'Ed25519', x: node.publicKey },
      // A machine's Pi host reads Adea as the principal Adea calls it as.
      principalId: CONTROL_PLANE_SERVICE_PRINCIPAL_ID,
      workspaceIds: [node.controlPlaneWorkspaceId],
      revokedCredentialIds: [],
    }
  }
}

function authorized(
  claims: ServiceCredentialClaims,
  trust: LeadProductServiceTrust,
  workspaceId: string,
  principalId: string,
  at: number,
  expectedAudience: string
): boolean {
  const issued = Date.parse(claims.issuedAt)
  const expires = Date.parse(claims.expiresAt)
  return (
    Number.isSafeInteger(at) &&
    at >= 0 &&
    claims.audience === expectedAudience &&
    claims.credentialKind === 'service' &&
    claims.issuer === trust.issuer &&
    claims.keyId === trust.keyId &&
    claims.principalId === trust.principalId &&
    principalId === trust.principalId &&
    trust.workspaceIds.includes(workspaceId) &&
    claims.workspaceIds.length === 1 &&
    claims.workspaceIds[0] === workspaceId &&
    claims.projectIds.length === 0 &&
    claims.scopes.includes('execution:read') &&
    !trust.revokedCredentialIds.includes(claims.credentialId) &&
    Number.isFinite(issued) &&
    Number.isFinite(expires) &&
    issued <= at &&
    expires > at &&
    expires > issued &&
    expires - issued <= lifetimeMs
  )
}

function decodedJson(value: string, maxLength: number): Record<string, unknown> | null {
  const bytes = decodeCanonical(value, maxLength)
  if (!bytes) return null
  return record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
}

function decodeCanonical(value: string, maxLength: number): Uint8Array<ArrayBuffer> | null {
  if (!value || value.length > maxLength || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value ? new Uint8Array(decoded) : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value)
  return actual.length === keys.length && actual.every((key) => keys.includes(key))
}
