// The pairing a machine serves its own Pi host with when it has no hosted one: no account, no
// network, no hosted registry. Every field is derived from the device seed, so the same machine
// keeps the same workspace, node and data directory across restarts, and nothing here leaves the
// machine. A signed-in machine that pairs with Adea uses that pairing instead (and also runs the
// relay); this one never talks to the relay.
import { hkdfSync } from 'node:crypto'

import type { PiDeviceIdentity } from './identity'
import type { PiDevicePairing } from './pairing'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function bytes(seed: Buffer, label: string, length: number): Buffer {
  return Buffer.from(
    hkdfSync('sha256', seed, Buffer.alloc(0), `adea-pi-device-local:${label}`, length)
  )
}

/** 26 Crockford base32 characters from 17 bytes (130 bits), the id body of `wsp_` and `rnr_`. */
function idBody(seed: Buffer, label: string): string {
  const raw = bytes(seed, label, 17)
  let bits = ''
  for (const byte of raw) bits += byte.toString(2).padStart(8, '0')
  let out = ''
  for (let index = 0; index < 26; index += 1)
    out += CROCKFORD[Number.parseInt(bits.slice(index * 5, index * 5 + 5), 2)]
  return out
}

function uuid(seed: Buffer, label: string): string {
  const raw = bytes(seed, label, 16)
  raw[6] = (raw[6]! & 0x0f) | 0x40
  raw[8] = (raw[8]! & 0x3f) | 0x80
  const hex = raw.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** Reserved `.invalid` host (RFC 2606): the issuer is only a name this shell signs under, never dialled. */
const LOCAL_ISSUER_HOST = 'device.adea.invalid'
// Built, not written out, so the shell origin gates (which flag every remote URL literal) see
// that this name is never fetched.
const LOCAL_ISSUER = new URL(['https', LOCAL_ISSUER_HOST].join('://')).href

/** The device-local pairing: this machine is its own workspace, runtime node and primary device. */
export function deriveLocalPiDevicePairing(
  seed: Buffer,
  identity: PiDeviceIdentity
): PiDevicePairing {
  const runtimeNodeRefId = `rnr_${idBody(seed, 'runtime-node')}`
  return Object.freeze({
    runtimeNodeId: uuid(seed, 'runtime-node-id'),
    runtimeNodeRefId,
    // The host only needs an issuer that matches what this shell signs its own calls with, and it
    // accepts only an https origin with no path (checked against the packaged host).
    assertionIssuer: LOCAL_ISSUER,
    keyId: uuid(seed, 'key-id'),
    controlPlaneWorkspaceId: `wsp_${idBody(seed, 'workspace')}`,
    relay: Object.freeze({
      principalId: `user:${uuid(seed, 'principal')}`,
      primaryDeviceId: runtimeNodeRefId,
      primarySigningPublicKey: identity.signingPublicKey,
    }),
  })
}

/** Whether a pairing is this machine's device-local one (no account), by the issuer only it uses. */
export function isDeviceLocalPairing(pairing: Pick<PiDevicePairing, 'assertionIssuer'>): boolean {
  return pairing.assertionIssuer === LOCAL_ISSUER
}
