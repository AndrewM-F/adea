// The relay client gives up on a handshake that neither opens nor fails, and dials again, so a
// stalled connect never leaves the machine without a socket or a retry pending.
import { describe, expect, test } from 'bun:test'

import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import type { PiDevicePairing } from '../shell/src/pi-device/pairing'
import {
  RELAY_ASSERTION_LIFETIME_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_ROTATE_BEFORE_MS,
  startPiDeviceRelay,
  type RelaySocket,
} from '../shell/src/pi-device/relay-client'

const identity = derivePiDeviceIdentity(Buffer.alloc(32, 3))
const NODE_REF = 'rnr_01JABCDEF0123456789ABCDEFH'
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

class StalledSocket implements RelaySocket {
  closed: number[] = []
  readonly listeners = new Map<string, () => void>()
  send() {}
  close(code = 1000) {
    this.closed.push(code)
  }
  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, listener as () => void)
  }
  emit(type: 'open' | 'close') {
    this.listeners.get(type)?.()
  }
}

function harness() {
  const sockets: StalledSocket[] = []
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = []
  const relay = startPiDeviceRelay({
    cloudOrigin: 'https://octy.ink',
    pairing,
    identity,
    hostOrigin: 'http://127.0.0.1:3210',
    hostReady: () => true,
    open: () => {
      const socket = new StalledSocket()
      sockets.push(socket)
      return socket
    },
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearTimer: (timer) => {
      ;(timer as { cleared: boolean }).cleared = true
    },
  })
  const live = (ms: number) => timers.filter((timer) => !timer.cleared && timer.ms === ms)
  const fire = (ms: number) => {
    const timer = live(ms).at(-1)!
    timer.cleared = true
    timer.callback()
  }
  return { relay, sockets, live, fire }
}

describe('relay connect timeout', () => {
  test('a handshake that never answers is closed and dialled again after backoff', () => {
    const { relay, sockets, live, fire } = harness()
    expect(sockets).toHaveLength(1)
    expect(live(RELAY_CONNECT_TIMEOUT_MS)).toHaveLength(1)
    fire(RELAY_CONNECT_TIMEOUT_MS)
    expect(sockets[0]!.closed).toEqual([1000])
    // Its late close does not schedule a second retry, and a late open is refused.
    sockets[0]!.emit('close')
    sockets[0]!.emit('open')
    expect(sockets[0]!.closed).toEqual([1000, 1000])
    expect(live(1_000)).toHaveLength(1)
    fire(1_000)
    expect(sockets).toHaveLength(2)
    sockets[1]!.emit('open')
    // Once open, the handshake timer is gone and only the rotation is pending.
    expect(live(RELAY_CONNECT_TIMEOUT_MS)).toHaveLength(0)
    expect(live(RELAY_ASSERTION_LIFETIME_MS - RELAY_ROTATE_BEFORE_MS)).toHaveLength(1)
    relay.stop()
  })

  test('a stalled rotation keeps the open socket and retries the next one', () => {
    const { relay, sockets, live, fire } = harness()
    sockets[0]!.emit('open')
    fire(RELAY_ASSERTION_LIFETIME_MS - RELAY_ROTATE_BEFORE_MS)
    expect(sockets).toHaveLength(2)
    fire(RELAY_CONNECT_TIMEOUT_MS)
    expect(sockets[1]!.closed).toEqual([1000])
    expect(sockets[0]!.closed).toEqual([])
    expect(live(1_000)).toHaveLength(1)
    relay.stop()
  })
})
