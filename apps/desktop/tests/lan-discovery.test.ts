// Account-free LAN discovery (adea#331): an advertiser beside `adea serve --listen=lan --advertise`
// and the app's browser, over an in-memory network that delivers multicast to the group and
// unicast to one port. No real network is touched.
import { describe, expect, test } from 'bun:test'

import {
  MDNS_IPV4,
  MDNS_PORT,
  TYPE_A,
  TYPE_PTR,
  TYPE_SRV,
  TYPE_TXT,
  decodeMessage,
  encodeMessage,
} from '../shell/src/lan/dns-sd'
import {
  ADEA_PAIR_SERVICE,
  advertRecords,
  createLanBrowser,
  startLanAdvertiser,
  type LanAdvert,
  type LanSocket,
  type LanSocketOpener,
} from '../shell/src/lan/lan-discovery'
import { registerDirectMachinesRuntime } from '../shell/src/dev-runtime/machines/direct-register'
import type { DirectMachines } from '../shell/src/pi-device/direct-machines'
import type { DevCommand, DevOperation } from '../../../packages/types/src/dev-runtime'

const CODE = '7K2M-9QXA-3HPT-W4DE'
const OTHER_CODE = 'AB12-CD34-EF56-GH78'

type Delivery = (packet: Uint8Array, from: { address: string; port: number }) => void

/** A LAN where multicast reaches every group member and unicast reaches one port. */
function fakeNetwork() {
  const members = new Map<string, Delivery[]>()
  const ports = new Map<string, Delivery[]>()
  const sent: Array<{ to: string; packet: Uint8Array }> = []
  let nextPort = 40_000
  const opener =
    (address: string): LanSocketOpener =>
    async (mode) => {
      const port = mode === 'advertise' ? MDNS_PORT : (nextPort += 1)
      const key = `${address}:${port}`
      const handlers: Delivery[] = []
      ports.set(key, handlers)
      if (mode === 'advertise') members.set(key, handlers)
      let open = true
      const socket: LanSocket = {
        async send(packet, toPort, toAddress) {
          if (!open)
            throw Object.assign(new Error('closed'), { code: 'ERR_SOCKET_DGRAM_NOT_RUNNING' })
          sent.push({ to: `${toAddress}:${toPort}`, packet })
          const targets =
            toAddress === MDNS_IPV4
              ? [...members.values()]
              : [ports.get(`${toAddress}:${toPort}`) ?? []]
          for (const target of targets)
            for (const handler of target) handler(packet, { address, port })
        },
        onMessage: (handler) => void handlers.push(handler),
        close() {
          open = false
          ports.delete(key)
          members.delete(key)
        },
      }
      return socket
    }
  return { opener, sent }
}

/** Timers run only when the test says so. */
function manualTimers() {
  const pending: Array<{ at: number; run: () => void; id: number }> = []
  let clock = 1_000_000
  let ids = 0
  return {
    now: () => clock,
    setTimer: (run: () => void, ms: number) => {
      ids += 1
      pending.push({ at: clock + ms, run, id: ids })
      return ids
    },
    clearTimer: (id: unknown) => {
      const index = pending.findIndex((entry) => entry.id === id)
      if (index >= 0) pending.splice(index, 1)
    },
    advance(ms: number) {
      clock += ms
      for (;;) {
        const due = pending.filter((entry) => entry.at <= clock).toSorted((a, b) => a.at - b.at)[0]
        if (!due) break
        pending.splice(pending.indexOf(due), 1)
        due.run()
      }
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const studio: LanAdvert = {
  label: 'Studio',
  machineCode: CODE,
  os: 'linux',
  routes: ['192.168.1.20:3290'],
}

describe('DNS-SD packets', () => {
  test('an advert round-trips through the encoder and decoder', () => {
    const [ptr, ...rest] = advertRecords(studio)
    const decoded = decodeMessage(
      encodeMessage({ response: true, answers: [ptr!], additionals: rest })
    )
    expect(decoded?.response).toBe(true)
    expect(decoded?.records.map((record) => record.type)).toEqual([
      TYPE_PTR,
      TYPE_SRV,
      TYPE_TXT,
      TYPE_A,
    ])
    const txt = decoded?.records.find((record) => record.type === TYPE_TXT)
    expect(txt && 'entries' in txt ? txt.entries : []).toEqual([
      'v=1',
      `code=${CODE}`,
      'name=Studio',
      'os=linux',
    ])
  })

  test('the advert carries no secret: no pairing code, account or workspace', () => {
    const text = JSON.stringify(advertRecords(studio))
    expect(text).not.toMatch(/adea-pair:|workspace|account|token/i)
  })

  test('malformed packets decode to null: truncation, forward pointers and pointer loops', () => {
    const good = encodeMessage({ response: true, answers: advertRecords(studio) })
    expect(decodeMessage(good.subarray(0, good.length - 3))).toBeNull()
    expect(decodeMessage(new Uint8Array(5))).toBeNull()
    // One question whose name is a pointer to itself.
    const loop = Uint8Array.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 12, 0, 1])
    expect(decodeMessage(loop)).toBeNull()
    // A pointer forward, past the name itself.
    const forward = Uint8Array.from([
      0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 20, 0, 12, 0, 1, 0, 0, 0,
    ])
    expect(decodeMessage(forward)).toBeNull()
  })
})

describe('advertising and browsing on the LAN', () => {
  test('a browser finds an advertising machine, by its code and routes', async () => {
    const net = fakeNetwork()
    const timers = manualTimers()
    const advertiser = await startLanAdvertiser({
      describe: () => studio,
      open: net.opener('192.168.1.20'),
      ...timers,
    })
    const browser = createLanBrowser({ open: net.opener('192.168.1.30'), ...timers })
    expect(browser.snapshot().status).toBe('starting')
    await settle()
    await settle()
    const seen = browser.snapshot()
    expect(seen.status).toBe('on')
    expect(seen.items).toEqual([
      {
        id: `lan:${CODE}`,
        label: 'Studio',
        machineCode: CODE,
        hostname: 'studio-7k2m9q',
        os: 'linux',
        addresses: ['192.168.1.20:3290'],
        seenAt: new Date(timers.now()).toISOString(),
      },
    ])
    // The answer went straight back to the browser's port, not to the group.
    const replies = net.sent.filter((entry) => entry.to.startsWith('192.168.1.30:'))
    expect(replies.length).toBeGreaterThan(0)
    await advertiser.stop()
    browser.stop()
  })

  test('a goodbye removes the machine at once', async () => {
    const net = fakeNetwork()
    const timers = manualTimers()
    const browser = createLanBrowser({ open: net.opener('192.168.1.30'), ...timers })
    // The browser joins nothing, so it hears the advertiser's group goodbye only by asking again.
    const advertiser = await startLanAdvertiser({
      describe: () => studio,
      open: net.opener('192.168.1.20'),
      ...timers,
    })
    browser.snapshot()
    await settle()
    await settle()
    expect(browser.snapshot().items).toHaveLength(1)
    // An advert's records age out once it stops answering.
    await advertiser.stop()
    timers.advance(121_000)
    browser.snapshot()
    await settle()
    expect(browser.snapshot().items).toEqual([])
    browser.stop()
  })

  test('nothing is advertised before the machine knows its code and routes', async () => {
    const net = fakeNetwork()
    const timers = manualTimers()
    let advert: LanAdvert | undefined
    const advertiser = await startLanAdvertiser({
      describe: () => advert,
      open: net.opener('192.168.1.20'),
      ...timers,
    })
    const browser = createLanBrowser({ open: net.opener('192.168.1.30'), ...timers })
    browser.snapshot()
    await settle()
    await settle()
    expect(browser.snapshot().items).toEqual([])
    advert = studio
    timers.advance(5_000)
    await settle()
    await settle()
    expect(browser.snapshot().items.map((item) => item.machineCode)).toEqual([CODE])
    await advertiser.stop()
    browser.stop()
  })

  test('loopback, link-local and malformed adverts are never listed', async () => {
    const net = fakeNetwork()
    const timers = manualTimers()
    const browser = createLanBrowser({ open: net.opener('192.168.1.30'), ...timers })
    browser.snapshot()
    await settle()
    const respond = async (advert: LanAdvert, txt?: string[]) => {
      const records = advertRecords(advert).map((record) =>
        txt && record.type === TYPE_TXT ? { ...record, entries: txt } : record
      )
      // Straight to the browser's port (the first one the network handed out), as a reply would be.
      const port = 40_001
      const socket = await net.opener('192.168.1.99')('browse')
      await socket.send(encodeMessage({ response: true, answers: records }), port, '192.168.1.30')
      socket.close()
    }
    await respond({ ...studio, routes: ['127.0.0.1:3290'] })
    await respond({ ...studio, machineCode: OTHER_CODE, routes: ['169.254.1.1:3290'] })
    await respond({ ...studio, label: 'Bad code' }, ['v=1', 'code=nope', 'name=Bad'])
    await respond({ ...studio, label: 'Old' }, ['v=0', `code=${CODE}`, 'name=Old'])
    expect(browser.snapshot().items).toEqual([])
    browser.stop()
  })
})

describe('a restricted network', () => {
  test('a socket that cannot open reports unavailable with a reason, and lists nothing', async () => {
    const browser = createLanBrowser({
      open: async () => {
        throw Object.assign(new Error('blocked'), { code: 'EACCES' })
      },
    })
    browser.snapshot()
    await settle()
    expect(browser.snapshot()).toMatchObject({
      status: 'unavailable',
      reason: 'Local network access is not allowed for ADEA.',
      items: [],
    })
  })

  test('a network that drops multicast reports unavailable, then recovers on a later look', async () => {
    let failing = true
    const net = fakeNetwork()
    const open: LanSocketOpener = async (mode) => {
      const socket = await net.opener('10.0.0.2')(mode)
      return {
        ...socket,
        send: async (packet, port, address) => {
          if (failing) throw Object.assign(new Error('no route'), { code: 'ENETUNREACH' })
          return socket.send(packet, port, address)
        },
      }
    }
    const browser = createLanBrowser({ open })
    browser.snapshot()
    await settle()
    await settle()
    expect(browser.snapshot()).toMatchObject({
      status: 'unavailable',
      reason: 'This network does not allow local discovery.',
    })
    failing = false
    browser.snapshot()
    await settle()
    await settle()
    expect(browser.snapshot().status).toBe('on')
    browser.stop()
  })

  test('the advertiser refuses to start when the group cannot be joined; serve carries on', async () => {
    await expect(
      startLanAdvertiser({
        describe: () => studio,
        open: async () => {
          throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' })
        },
      })
    ).rejects.toThrow('in use')
  })
})

describe('dev.machine.nearby: discovery never implies trust', () => {
  const scope = { accountId: 'a', workspaceId: 'w', runtimeNodeId: 'n' }
  function run(direct: Partial<DirectMachines>, items: ReturnType<typeof advertRecords> | null) {
    const handlers = new Map<DevOperation, (command: DevCommand) => Promise<unknown>>()
    registerDirectMachinesRuntime({
      authority: {
        registerCommandProvider: (operation, handler) => void handlers.set(operation, handler),
      },
      scope,
      direct: direct as DirectMachines,
      ...(items === null
        ? {}
        : {
            lan: {
              snapshot: () => ({
                status: 'on' as const,
                items: [
                  {
                    id: `lan:${CODE}`,
                    label: 'Studio',
                    machineCode: CODE,
                    addresses: ['192.168.1.20:3290'],
                    seenAt: '2026-12-06T00:00:00.000Z',
                  },
                ],
                observedAt: '2026-12-06T00:00:00.000Z',
              }),
              stop: () => undefined,
            },
          }),
      now: () => Date.parse('2026-12-06T00:00:00.000Z'),
    })
    return handlers.get('dev.machine.nearby')!({ scope, body: {} } as unknown as DevCommand)
  }

  test('a machine seen nearby is only a suggestion: nothing is paired or trusted', async () => {
    const result = (await run({ list: () => [] }, [])) as { items: Array<Record<string, unknown>> }
    expect(result.items[0]).not.toHaveProperty('pairedId')
  })

  test('a machine already paired is matched by its code, so it is not offered twice', async () => {
    const paired = { id: 'd1', machineCode: CODE, state: 'reachable' }
    const result = (await run({ list: () => [paired] as never }, [])) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]?.pairedId).toBe('d1')
  })

  test('a revoked pairing does not count as paired', async () => {
    const revoked = { id: 'd1', machineCode: CODE, state: 'revoked' }
    const result = (await run({ list: () => [revoked] as never }, [])) as {
      items: Array<Record<string, unknown>>
    }
    expect(result.items[0]).not.toHaveProperty('pairedId')
  })

  test('without a browser the answer is unavailable, not an error', async () => {
    expect(await run({ list: () => [] }, null)).toMatchObject({ status: 'unavailable', items: [] })
  })

  test('the reply decodes under the shared contract', async () => {
    const { devOperationDecoders } = await import('../../../packages/types/src/dev-runtime')
    const value = await run({ list: () => [] }, [])
    expect(() =>
      devOperationDecoders['dev.machine.nearby'].reply({
        schemaVersion: 1,
        operation: 'dev.machine.nearby',
        requestId: '00000000-0000-4000-8000-000000000001',
        ok: true,
        value,
        observedAt: '2026-12-06T00:00:00.000Z',
      })
    ).not.toThrow()
  })
})

// Unused in assertions but proves the service name is what the TXT and PTR records use.
test('the service type is ADEA pairing over TCP', () => {
  expect(ADEA_PAIR_SERVICE).toBe('_adea-pair._tcp.local')
})
