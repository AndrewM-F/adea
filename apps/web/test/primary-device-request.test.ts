import { describe, expect, test } from 'bun:test'
import {
  generateRelaySigningKeyPair,
  signRelayBytes,
} from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  piRelayPrimaryRequestSigningInput,
  PI_RELAY_PRIMARY_REQUEST_HEADERS,
} from '@adea-ai/types/pi-device-relay'

import { verifyPrimaryDeviceRequest } from '../src/server/primary-device-request'

const deviceId = `rnr_${'2'.repeat(26)}`
const path = '/api/v1/workspaces/0b5f3f9e-8d9c-4e6b-9a1f-6c7d8e9f0a1b/content-migration'
const now = Date.parse('2026-10-31T12:00:00.000Z')

async function signed(
  key: Awaited<ReturnType<typeof generateRelaySigningKeyPair>>,
  input: Partial<{
    method: string
    pathWithQuery: string
    deviceId: string
    timestamp: string
    nonce: string
    body: string
  }> = {}
) {
  const fields = {
    method: 'POST',
    pathWithQuery: path,
    deviceId,
    timestamp: new Date(now).toISOString(),
    nonce: 'n'.repeat(32),
    body: '{"seals":[]}',
    ...input,
  }
  const signature = await signRelayBytes(
    key.privateKey,
    await piRelayPrimaryRequestSigningInput(fields)
  )
  return { request: fields, signature }
}

function request(
  signature: string,
  fields: Readonly<{
    method: string
    pathWithQuery: string
    deviceId: string
    timestamp: string
    nonce: string
  }>
) {
  return new Request(`https://adea.example${fields.pathWithQuery}`, {
    method: fields.method,
    headers: {
      [PI_RELAY_PRIMARY_REQUEST_HEADERS.device]: fields.deviceId,
      [PI_RELAY_PRIMARY_REQUEST_HEADERS.timestamp]: fields.timestamp,
      [PI_RELAY_PRIMARY_REQUEST_HEADERS.nonce]: fields.nonce,
      [PI_RELAY_PRIMARY_REQUEST_HEADERS.signature]: signature,
    },
  })
}

describe('primary device requests', () => {
  test('pass only when the primary device signed this exact request just now', async () => {
    const primary = await generateRelaySigningKeyPair('device')
    const other = await generateRelaySigningKeyPair('device')
    const pinned = { primaryDeviceId: deviceId, primarySigningPublicKey: primary.publicKey }
    const good = await signed(primary)
    const verify = (candidate: Request, body: string, at = now) =>
      verifyPrimaryDeviceRequest(candidate, body, pinned, at)

    expect(await verify(request(good.signature, good.request), good.request.body)).toBe(true)
    // Another machine's key, or the same key over a changed body, path, method or device.
    const foreign = await signed(other)
    expect(await verify(request(foreign.signature, foreign.request), good.request.body)).toBe(false)
    expect(await verify(request(good.signature, good.request), '{"seals":[1]}')).toBe(false)
    for (const changed of [
      { pathWithQuery: path.replace('0b5f', '1b5f') },
      { pathWithQuery: `${path}?after=7` },
      { method: 'GET' },
      { deviceId: `rnr_${'3'.repeat(26)}` },
    ])
      expect(
        await verify(request(good.signature, { ...good.request, ...changed }), good.request.body)
      ).toBe(false)
    // A query is part of what is signed.
    const paged = await signed(primary, {
      method: 'GET',
      pathWithQuery: `${path}?after=7`,
      body: '',
    })
    expect(await verify(request(paged.signature, paged.request), '')).toBe(true)
    // Outside the skew either way, or with a time written another way.
    expect(
      await verify(request(good.signature, good.request), good.request.body, now + 61_000)
    ).toBe(false)
    expect(
      await verify(request(good.signature, good.request), good.request.body, now - 61_000)
    ).toBe(false)
    const loose = await signed(primary, { timestamp: '2026-10-31T12:00:00Z' })
    expect(await verify(request(loose.signature, loose.request), good.request.body)).toBe(false)
    const short = await signed(primary, { nonce: 'short' })
    expect(await verify(request(short.signature, short.request), good.request.body)).toBe(false)
    // A device other than the current primary is refused even with its own valid signature.
    const moved = {
      primaryDeviceId: `rnr_${'3'.repeat(26)}`,
      primarySigningPublicKey: other.publicKey,
    }
    expect(
      await verifyPrimaryDeviceRequest(
        request(foreign.signature, foreign.request),
        good.request.body,
        moved,
        now
      )
    ).toBe(false)
  })
})
