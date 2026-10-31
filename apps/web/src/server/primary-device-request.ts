import { verifyRelayBytes } from '@adea-ai/runtime-gateway-protocol/device-relay'
import {
  piRelayPrimaryRequestSigningInput,
  PI_RELAY_PRIMARY_REQUEST_HEADERS,
  PI_RELAY_PRIMARY_REQUEST_SKEW_MS,
} from '@adea-ai/types/pi-device-relay'

import type { RelayPrimaryDevice } from './pi-device-relay-primary'

const NONCE = /^[A-Za-z0-9_-]{22,64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/

/**
 * Whether the request carries the primary device's signature over this exact request, made within
 * the allowed skew of now. The key is the one the primary device paired with and every machine
 * pinned, so the desktop session alone, or any other machine, cannot pass. A request replayed
 * within the skew repeats a page the device already read, or a batch that changes nothing twice.
 */
export async function verifyPrimaryDeviceRequest(
  request: Request,
  body: string,
  primary: RelayPrimaryDevice,
  now: number
): Promise<boolean> {
  const header = (name: keyof typeof PI_RELAY_PRIMARY_REQUEST_HEADERS) =>
    request.headers.get(PI_RELAY_PRIMARY_REQUEST_HEADERS[name]) ?? ''
  const timestamp = header('timestamp')
  const signedAt = Date.parse(timestamp)
  if (
    header('device') !== primary.primaryDeviceId ||
    !Number.isFinite(signedAt) ||
    new Date(signedAt).toISOString() !== timestamp ||
    Math.abs(now - signedAt) > PI_RELAY_PRIMARY_REQUEST_SKEW_MS ||
    !NONCE.test(header('nonce')) ||
    !SIGNATURE.test(header('signature'))
  )
    return false
  const url = new URL(request.url)
  const input = await piRelayPrimaryRequestSigningInput({
    method: request.method,
    pathWithQuery: `${url.pathname}${url.search}`,
    deviceId: primary.primaryDeviceId,
    timestamp,
    nonce: header('nonce'),
    body,
  })
  return verifyRelayBytes(primary.primarySigningPublicKey, header('signature'), input)
}
