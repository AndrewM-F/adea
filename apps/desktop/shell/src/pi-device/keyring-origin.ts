// Two signers share one primary device key and one workspace: the in-process loopback session
// (local-agent/host-session.ts), which hands this machine's own Pi host a keyring listing only this
// machine's keys, and the primary device's published keyring (relay-keyring.ts), which grows with
// every approval and revocation. Both reach the same host. The signed keyring format (version 1) has
// no field that says which signer made it, so they are kept apart by what they sign:
//
// - the local keyring is always revision 1 and is issued at the Unix epoch, a time no published
//   keyring is ever signed at;
// - the published keyring starts at revision 3 and only grows, so it never shares a revision with
//   the local keyring, nor with the local keyring that releases before this change signed
//   (revision 2, issued at 2026-01-01T00:00:00.000Z). A stored one below revision 3 is carried
//   forward to revision 3 with the same entries.
//
// A published keyring is therefore always numerically newer than any local one, which is the order
// the host keeps them in: a host that holds the published keyring keeps it.
import type { AuthorizedSenderKeyringBody } from '@adea-ai/runtime-gateway-protocol/device-relay'

/** The only revision the local keyring is signed at. */
export const LOCAL_KEYRING_REVISION = 1
/** The local keyring's issue time, and its entries' approval time: a time nothing else signs. */
export const LOCAL_KEYRING_ISSUED_AT = '1970-01-01T00:00:00.000Z'
/** What releases up to v0.124.1 signed the local keyring at; hosts may still hold it. */
export const LEGACY_LOCAL_KEYRING_REVISION = 2
export const LEGACY_LOCAL_KEYRING_ISSUED_AT = '2026-01-01T00:00:00.000Z'
/** The first revision of a published keyring; every later one is higher. */
export const CLOUD_KEYRING_FIRST_REVISION = 3

/**
 * Which signer made a keyring, from its signed body alone: `local` and `legacy_local` for the
 * loopback session's keyring, `cloud` for the primary device's published one, `invalid` for a body neither
 * signs (the local issue time at any other revision).
 */
type KeyringOrigin = 'local' | 'legacy_local' | 'cloud' | 'invalid'

export function keyringOrigin(
  keyring: Pick<AuthorizedSenderKeyringBody, 'revision' | 'issuedAt'>
): KeyringOrigin {
  if (keyring.issuedAt === LOCAL_KEYRING_ISSUED_AT)
    return keyring.revision === LOCAL_KEYRING_REVISION ? 'local' : 'invalid'
  if (
    keyring.issuedAt === LEGACY_LOCAL_KEYRING_ISSUED_AT &&
    keyring.revision === LEGACY_LOCAL_KEYRING_REVISION
  )
    return 'legacy_local'
  return 'cloud'
}

/**
 * Throws unless the body is one the primary device may publish: at or above the first published
 * revision, and at an issue time the local keyring never uses. Checked before every signature.
 */
export function assertCloudKeyringBody(
  body: Pick<AuthorizedSenderKeyringBody, 'revision' | 'issuedAt'>
): void {
  if (
    body.revision < CLOUD_KEYRING_FIRST_REVISION ||
    body.issuedAt === LOCAL_KEYRING_ISSUED_AT ||
    body.issuedAt === LEGACY_LOCAL_KEYRING_ISSUED_AT
  )
    throw new Error('PI_RELAY_KEYRING_RESERVED')
}
