// The short-lived service assertion this machine signs with its runtime node signing key: the
// relay connect credential (audience `adea-pi-relay`) and the same shape Adea verifies for the
// Pi host's product reads. Adea accepts it only for the one Control Plane workspace the node is
// paired to, for at most five minutes, and only while the node is paired and the key current.
import { randomUUID, sign, type KeyObject } from 'node:crypto'

/**
 * The issuer the machine's own Pi host is configured with and every assertion this shell signs for
 * it carries. The packaged host accepts only an https origin with no path, so a hosted pairing's
 * node issuer (which names the node by a path, for Adea's relay) is reduced to its origin here.
 * The relay connect credential keeps the full issuer: Adea verifies that one.
 */
export function piHostAssertionIssuer(pairing: Readonly<{ assertionIssuer: string }>): string {
  return `${new URL(pairing.assertionIssuer).origin}/`
}

/** Adea's service principal: the Pi host acts for Adea, inside the node's own workspace. */
export const PI_DEVICE_PRINCIPAL_ID = 'svc_agent-hq'

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

export function signPiDeviceAssertion(
  input: Readonly<{
    audience: string
    keyId: string
    /** The issuer Adea names this node by, as pairing returned it. */
    issuer: string
    controlPlaneWorkspaceId: string
    signingKey: KeyObject
    /** Defaults to the product read the Pi host makes back to Adea. */
    scopes?: readonly string[]
    now: number
    lifetimeMs: number
  }>
): Readonly<{ token: string; expiresAt: number }> {
  if (!(input.lifetimeMs > 0 && input.lifetimeMs <= 300_000))
    throw new Error('PI_DEVICE_ASSERTION_LIFETIME_INVALID')
  const expiresAt = input.now + input.lifetimeMs
  const claims = {
    audience: input.audience,
    credentialId: `pi-device-${randomUUID()}`,
    credentialKind: 'service',
    expiresAt: new Date(expiresAt).toISOString(),
    issuedAt: new Date(input.now).toISOString(),
    issuer: input.issuer,
    keyId: input.keyId,
    principalId: PI_DEVICE_PRINCIPAL_ID,
    projectIds: [],
    scopes: [...(input.scopes ?? ['execution:read'])],
    workspaceIds: [input.controlPlaneWorkspaceId],
  }
  const signed = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: input.keyId })}.${encode(claims)}`
  const signature = sign(null, Buffer.from(signed), input.signingKey).toString('base64url')
  return { token: `${signed}.${signature}`, expiresAt }
}
