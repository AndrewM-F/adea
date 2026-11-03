import { describe, expect, test } from 'bun:test'

import { piHostAssertionIssuer } from '../shell/src/pi-device/assertion'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'

const WORKSPACE = /^wsp_[0-9A-HJKMNP-TV-Z]{26}$/
const RUNTIME_NODE_REF = /^rnr_[0-9A-HJKMNP-TV-Z]{26}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const RAW_KEY = /^[A-Za-z0-9_-]{43}$/

describe('device-local Pi pairing', () => {
  const seed = Buffer.alloc(32, 7)
  const identity = derivePiDeviceIdentity(seed)

  test('has the shapes a hosted pairing has, so the same host and callers accept it', () => {
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    expect(pairing.controlPlaneWorkspaceId).toMatch(WORKSPACE)
    expect(pairing.runtimeNodeRefId).toMatch(RUNTIME_NODE_REF)
    expect(pairing.runtimeNodeId).toMatch(UUID)
    expect(pairing.keyId).toMatch(UUID)
    // The packaged host accepts only an https origin with no path as its issuer.
    const issuer = new URL(pairing.assertionIssuer)
    expect([issuer.protocol, issuer.pathname, issuer.search, issuer.hash]).toEqual([
      'https:',
      '/',
      '',
      '',
    ])
    expect(pairing.relay.principalId).toMatch(/^user:[A-Za-z0-9_-]{1,128}$/)
    expect(pairing.relay.primarySigningPublicKey).toMatch(RAW_KEY)
  })

  test('makes this machine its own primary device', () => {
    const pairing = deriveLocalPiDevicePairing(seed, identity)
    expect(pairing.relay.primaryDeviceId).toBe(pairing.runtimeNodeRefId)
    expect(pairing.relay.primarySigningPublicKey).toBe(identity.signingPublicKey)
  })

  test('is the same on every start of one machine and different on another', () => {
    const again = deriveLocalPiDevicePairing(seed, identity)
    expect(again).toEqual(deriveLocalPiDevicePairing(seed, identity))
    const other = Buffer.alloc(32, 9)
    const otherPairing = deriveLocalPiDevicePairing(other, derivePiDeviceIdentity(other))
    expect(otherPairing.controlPlaneWorkspaceId).not.toBe(again.controlPlaneWorkspaceId)
    expect(otherPairing.runtimeNodeRefId).not.toBe(again.runtimeNodeRefId)
  })
})

describe('the issuer the packaged host is configured with', () => {
  test('is the origin of a hosted node issuer, which names the node by a path for Adea', () => {
    expect(
      piHostAssertionIssuer({ assertionIssuer: 'https://runtime-nodes.adea.invalid/rnr_01ABC' })
    ).toBe('https://runtime-nodes.adea.invalid/')
  })

  test('leaves an origin-only issuer, such as the device-local one, as it is', () => {
    const seed = Buffer.alloc(32, 7)
    const pairing = deriveLocalPiDevicePairing(seed, derivePiDeviceIdentity(seed))
    expect(piHostAssertionIssuer(pairing)).toBe(pairing.assertionIssuer)
  })
})
