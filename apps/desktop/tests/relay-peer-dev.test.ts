// Dev requests that reach this app through the account relay (adea#315): the relay client hands an
// envelope whose signed header names PEER_DEV_RELAY_SCHEMA_VERSION to the app's Dev Runtime, never
// to the Pi host, after the grant gate; everything else goes to the host as before.
import { describe, expect, test } from 'bun:test'

import { PEER_DEV_RELAY_SCHEMA_VERSION } from '../../../packages/types/src/peer-dev'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import { startPiDeviceRelay, type RelaySocket } from '../shell/src/pi-device/relay-client'

const identity = derivePiDeviceIdentity(Buffer.alloc(32, 5))
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFJ'
const pairing: PiDevicePairing = {
  runtimeNodeId: 'node-1',
  runtimeNodeRefId: NODE_REF,
  assertionIssuer: `https://runtime-nodes.adea.invalid/${NODE_REF}`,
  keyId: '33333333-3333-4333-8333-333333333333',
  controlPlaneWorkspaceId: 'wsp_01JABCDEF0123456789ABCDEFG',
  relay: {
    principalId: 'user:user-1',
    primaryDeviceId: NODE_REF,
    primarySigningPublicKey: identity.signingPublicKey,
  },
}

class Socket implements RelaySocket {
  readonly sent: string[] = []
  readonly listeners = new Map<string, (event?: unknown) => void>()
  send(text: string) {
    this.sent.push(text)
  }
  close() {}
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, listener as (event?: unknown) => void)
  }
  emit(type: 'open' | 'message', event?: unknown) {
    this.listeners.get(type)?.(event)
  }
}

const header = (payloadSchemaVersion: number) =>
  JSON.stringify({
    direction: 'command',
    payloadType: 'device_request',
    payloadSchemaVersion,
    senderKeyId: 'k1',
  })

function harness(
  options: Readonly<{
    hostReady?: boolean
    gate?: (envelope: string) => Promise<{ status: number; code: string } | undefined>
  }> = {}
) {
  const socket = new Socket()
  const hostCalls: string[] = []
  const devCalls: string[] = []
  const relay = startPiDeviceRelay({
    cloudOrigin: 'https://octy.ink',
    pairing,
    identity,
    hostOrigin: 'http://127.0.0.1:3210',
    hostReady: () => options.hostReady ?? true,
    open: () => socket,
    setTimer: () => 0,
    clearTimer: () => undefined,
    fetchImpl: (async (_url: unknown, init?: { body?: string }) => {
      hostCalls.push(String(init?.body))
      return new Response('{"from":"host"}', { status: 200 })
    }) as typeof fetch,
    peerDev: async (envelope) => {
      devCalls.push(envelope)
      return { status: 200, body: { from: 'dev' } }
    },
    ...(options.gate ? { gate: options.gate } : {}),
  })
  socket.emit('open')
  const send = async (id: string, envelope: string) => {
    socket.emit('message', { data: JSON.stringify({ type: 'envelope', id, envelope }) })
    for (let tick = 0; tick < 20 && !socket.sent.some((text) => text.includes(id)); tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 1))
    return JSON.parse(socket.sent.find((text) => text.includes(id))!) as {
      status: number
      body: string
    }
  }
  return { relay, send, hostCalls, devCalls }
}

describe('Dev requests through the account relay', () => {
  test('a Dev envelope goes to the Dev Runtime, any other to the host', async () => {
    const { relay, send, hostCalls, devCalls } = harness()
    const dev = await send('frame_dev_0000000001', header(PEER_DEV_RELAY_SCHEMA_VERSION))
    expect(dev).toMatchObject({ status: 200, body: '{"from":"dev"}' })
    const pi = await send('frame_pi_00000000001', header(1))
    expect(pi).toMatchObject({ status: 200, body: '{"from":"host"}' })
    expect(devCalls).toHaveLength(1)
    expect(hostCalls).toHaveLength(1)
    relay.stop()
  })

  test('a Dev envelope does not wait for the Pi host to be ready', async () => {
    const { relay, send, devCalls } = harness({ hostReady: false })
    const dev = await send('frame_dev_0000000002', header(PEER_DEV_RELAY_SCHEMA_VERSION))
    expect(dev.status).toBe(200)
    expect(devCalls).toHaveLength(1)
    relay.stop()
  })

  test('the gate still refuses first, but a view grant reaches the Dev Runtime', async () => {
    let code = 'CONTROL_GRANT_PENDING'
    const { relay, send, devCalls } = harness({
      gate: async () => ({ status: 403, code }),
    })
    const pending = await send('frame_dev_0000000003', header(PEER_DEV_RELAY_SCHEMA_VERSION))
    expect(pending).toMatchObject({ status: 403, body: '{"code":"CONTROL_GRANT_PENDING"}' })
    expect(devCalls).toHaveLength(0)
    code = 'CONTROL_GRANT_VIEW_ONLY'
    const view = await send('frame_dev_0000000004', header(PEER_DEV_RELAY_SCHEMA_VERSION))
    expect(view.status).toBe(200)
    expect(devCalls).toHaveLength(1)
    // A Pi command from a view grant is still refused.
    const pi = await send('frame_pi_00000000005', header(1))
    expect(pi).toMatchObject({ status: 403 })
    relay.stop()
  })
})
