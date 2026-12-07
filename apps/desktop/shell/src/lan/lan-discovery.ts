// Account-free discovery of ADEA machines on the local network (adea#331), over multicast DNS
// service discovery (RFC 6762, RFC 6763).
//
// Two halves, both off until asked for:
//
//   - The advertiser runs beside `adea serve --listen=lan --advertise`. It answers questions for
//     `_adea-pair._tcp.local` with this machine's label, its machine code (the fingerprint of its
//     public signing key, as `adea status` prints it) and the routes its pairing listener answers
//     on. Nothing secret is advertised: no pairing code, no account, no workspace.
//   - The browser runs in the app while the person looks at Add machine. It asks the question from
//     an ephemeral port, so answers come back by unicast (RFC 6762 §6.7) and nothing here needs to
//     share port 5353 with the system's own responder. It stops on its own once nobody has looked
//     for a minute.
//
// Seeing a machine never trusts it. Pairing still takes the one-time code shown on that machine
// (CPace in direct-pairing.ts), and the app compares the advertised machine code with the key it
// actually paired with. A spoofed advert can at most waste the person's attempt.
import { createSocket, type Socket } from 'node:dgram'

import type { NearbyMachine, NearbyMachines } from '../../../../../packages/types/src/dev-runtime'
import { isDirectPairAddress } from '../../../../../packages/types/src/direct-pair'
import {
  MDNS_IPV4,
  MDNS_PORT,
  TYPE_A,
  TYPE_AAAA,
  TYPE_ANY,
  TYPE_PTR,
  TYPE_SRV,
  TYPE_TXT,
  decodeMessage,
  encodeMessage,
  normalName,
  txtAttributes,
  type DnsRecord,
} from './dns-sd'

export const ADEA_PAIR_SERVICE = '_adea-pair._tcp.local'
const TXT_VERSION = '1'
/** How long an advert is good for; a machine that stops answering drops out after this. */
const ADVERT_TTL_S = 120
const MAX_NEARBY = 32
const MAX_LABEL = 63
const MACHINE_CODE = /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){3}$/
const OS_VALUES = new Set(['macos', 'linux', 'windows'])

/** What an advertising machine says about itself. */
export type LanAdvert = Readonly<{
  label: string
  machineCode: string
  os?: 'macos' | 'linux' | 'windows'
  /** `ip:port` routes of the pairing listener; only LAN ones are advertised. */
  routes: readonly string[]
}>

/** A UDP socket as discovery uses it; the system's by default, an in-memory one in tests. */
export type LanSocket = Readonly<{
  send(packet: Uint8Array, port: number, address: string): Promise<void>
  onMessage(
    handler: (packet: Uint8Array, from: Readonly<{ address: string; port: number }>) => void
  ): void
  close(): void
}>

/** `browse` binds an ephemeral port; `advertise` joins the mDNS group on 5353. */
export type LanSocketOpener = (mode: 'browse' | 'advertise') => Promise<LanSocket>

const openSystemLanSocket: LanSocketOpener = (mode) =>
  new Promise((resolve, reject) => {
    let socket: Socket
    try {
      socket = createSocket({ type: 'udp4', reuseAddr: true })
    } catch (error) {
      reject(error)
      return
    }
    const fail = (error: unknown) => {
      try {
        socket.close()
      } catch {
        // Already closed.
      }
      reject(error)
    }
    socket.once('error', fail)
    socket.bind(mode === 'advertise' ? MDNS_PORT : 0, () => {
      try {
        if (mode === 'advertise') {
          socket.addMembership(MDNS_IPV4)
          socket.setMulticastTTL(255)
        }
      } catch (error) {
        fail(error)
        return
      }
      socket.off('error', fail)
      // Later errors (a network that went away) are read as silence, not as a crash.
      socket.on('error', () => undefined)
      resolve({
        send: (packet, port, address) =>
          new Promise((done, failed) =>
            socket.send(packet, port, address, (error) => (error ? failed(error) : done()))
          ),
        onMessage: (handler) =>
          socket.on('message', (message, from) =>
            handler(new Uint8Array(message), { address: from.address, port: from.port })
          ),
        close: () => {
          try {
            socket.close()
          } catch {
            // Already closed.
          }
        },
      })
    })
  })

/** A DNS label from a person's label: what DNS-SD instance and host names may hold. */
function dnsLabel(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'adea'
  )
}

/** The records an advert answers with: PTR, then SRV and TXT for the instance, then addresses. */
export function advertRecords(advert: LanAdvert, ttl: number = ADVERT_TTL_S): DnsRecord[] {
  const suffix = advert.machineCode.replace(/-/g, '').slice(0, 6).toLowerCase()
  const instance = `${dnsLabel(advert.label)}-${suffix}.${ADEA_PAIR_SERVICE}`
  const target = `${dnsLabel(advert.label)}-${suffix}.local`
  const routes = advert.routes.filter(isDirectPairAddress).slice(0, 8)
  const port = Number(routes[0]?.slice(routes[0].lastIndexOf(':') + 1) ?? 0)
  const addresses = routes
    .filter((route) => route.endsWith(`:${port}`))
    .map((route) => route.slice(0, route.lastIndexOf(':')).replace(/^\[|\]$/g, ''))
  return [
    { type: TYPE_PTR, name: ADEA_PAIR_SERVICE, ttl, target: instance },
    { type: TYPE_SRV, name: instance, ttl, port, target },
    {
      type: TYPE_TXT,
      name: instance,
      ttl,
      entries: [
        `v=${TXT_VERSION}`,
        `code=${advert.machineCode}`,
        `name=${advert.label.slice(0, MAX_LABEL)}`,
        ...(advert.os ? [`os=${advert.os}`] : []),
      ],
    },
    ...addresses.map((address): DnsRecord =>
      address.includes(':')
        ? { type: TYPE_AAAA, name: target, ttl, address }
        : { type: TYPE_A, name: target, ttl, address }
    ),
  ]
}

export type LanAdvertiser = Readonly<{ stop(): Promise<void> }>

/**
 * Answers questions for ADEA machines on the LAN until stopped. `describe` is read for every
 * answer, so a label or route change is advertised at once; while it is undefined nothing is
 * answered. Throws (rejects) when the system will not join the mDNS group: the caller logs it and
 * serves on without advertising.
 */
export async function startLanAdvertiser(
  input: Readonly<{
    describe: () => LanAdvert | undefined
    open?: LanSocketOpener
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
  }>
): Promise<LanAdvertiser> {
  const socket = await (input.open ?? openSystemLanSocket)('advertise')
  const setTimer = input.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    input.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  let stopped = false
  const send = (packet: Uint8Array, port: number, address: string) =>
    socket.send(packet, port, address).catch(() => undefined)
  const announce = (ttl: number) => {
    const advert = input.describe()
    if (!advert || advert.routes.filter(isDirectPairAddress).length === 0) return Promise.resolve()
    const [ptr, ...rest] = advertRecords(advert, ttl)
    return send(
      encodeMessage({ response: true, answers: [ptr!], additionals: rest }),
      MDNS_PORT,
      MDNS_IPV4
    )
  }
  socket.onMessage((packet, from) => {
    if (stopped) return
    const message = decodeMessage(packet)
    if (!message || message.response) return
    const advert = input.describe()
    if (!advert) return
    const records = advertRecords(advert)
    const [ptr, srv, txt, ...addresses] = records
    const asked = message.questions.filter(
      (question) =>
        (question.type === TYPE_PTR || question.type === TYPE_ANY) &&
        question.name === ADEA_PAIR_SERVICE
    )
    const instanceAsked = message.questions.some(
      (question) =>
        question.name === normalName(srv!.name) &&
        [TYPE_SRV, TYPE_TXT, TYPE_ANY].includes(question.type)
    )
    if (asked.length === 0 && !instanceAsked) return
    // A question from a port other than 5353 is a one-shot querier: answer it directly, echoing
    // its id and question (RFC 6762 §6.7). Otherwise answer the group.
    const legacy = from.port !== MDNS_PORT
    const reply = encodeMessage({
      id: legacy ? message.id : 0,
      response: true,
      ...(legacy ? { questions: message.questions.slice(0, 4) } : {}),
      answers: asked.length > 0 ? [ptr!] : [srv!, txt!],
      additionals: asked.length > 0 ? [srv!, txt!, ...addresses] : addresses,
    })
    void (legacy ? send(reply, from.port, from.address) : send(reply, MDNS_PORT, MDNS_IPV4))
  })
  // Two announcements a second apart, as RFC 6762 §8.3 asks.
  void announce(ADVERT_TTL_S)
  const second = setTimer(() => void announce(ADVERT_TTL_S), 1_000)
  return {
    async stop() {
      if (stopped) return
      stopped = true
      clearTimer(second)
      // A goodbye (TTL 0) so browsers drop this machine now rather than when the TTL runs out.
      await announce(0)
      socket.close()
    },
  }
}

type Sighting = { expiresAt: number }
type Instance = Sighting & {
  port?: number
  target?: string
  attributes?: ReadonlyMap<string, string>
  srvExpiresAt?: number
  txtExpiresAt?: number
}

/** The nearby machines an answer set describes; pure, so tests can feed records directly. */
function nearbyFromRecords(
  state: Readonly<{
    instances: ReadonlyMap<string, Instance>
    addresses: ReadonlyMap<string, Map<string, number>>
  }>,
  now: number
): NearbyMachine[] {
  const byCode = new Map<string, NearbyMachine>()
  for (const instance of state.instances.values()) {
    if (instance.expiresAt <= now) continue
    if (!instance.target || !instance.port || (instance.srvExpiresAt ?? 0) <= now) continue
    if (!instance.attributes || (instance.txtExpiresAt ?? 0) <= now) continue
    const attributes = instance.attributes
    if (attributes.get('v') !== TXT_VERSION) continue
    const machineCode = attributes.get('code') ?? ''
    if (!MACHINE_CODE.test(machineCode)) continue
    const label = [...(attributes.get('name') ?? '')]
      .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
      .join('')
      .trim()
    if (!label) continue
    const os = attributes.get('os')
    const routes = [...(state.addresses.get(instance.target)?.entries() ?? [])]
      .filter(([, expiresAt]) => expiresAt > now)
      .map(([address]) =>
        address.includes(':') ? `[${address}]:${instance.port}` : `${address}:${instance.port}`
      )
      .filter(isDirectPairAddress)
      .slice(0, 8)
    if (routes.length === 0) continue
    const hostname = instance.target.replace(/\.local$/, '')
    // One row per machine code: an instance renamed or seen on two interfaces is one machine.
    const existing = byCode.get(machineCode)
    if (existing) {
      byCode.set(machineCode, {
        ...existing,
        addresses: [...new Set([...existing.addresses, ...routes])].slice(0, 8),
      })
      continue
    }
    byCode.set(machineCode, {
      id: `lan:${machineCode}`,
      label: label.slice(0, MAX_LABEL),
      machineCode,
      ...(hostname && hostname.length <= 253 ? { hostname } : {}),
      ...(os && OS_VALUES.has(os) ? { os: os as NonNullable<NearbyMachine['os']> } : {}),
      addresses: routes,
      seenAt: new Date(now).toISOString(),
    })
  }
  return [...byCode.values()]
    .toSorted((left, right) => left.label.localeCompare(right.label))
    .slice(0, MAX_NEARBY)
}

export type LanBrowser = Readonly<{
  /** What is nearby now; starts browsing when it is not running, and keeps it running a while. */
  snapshot(): NearbyMachines
  stop(): void
}>

/**
 * The app's side: asks for ADEA machines while someone looks, and keeps what answers. A socket
 * that cannot open or send reports `unavailable` with the reason, and is tried again on a later
 * look, so a network that comes back is noticed.
 */
export function createLanBrowser(
  input: Readonly<{
    open?: LanSocketOpener
    now?: () => number
    setTimer?: (callback: () => void, ms: number) => unknown
    clearTimer?: (timer: unknown) => void
    /** How long browsing continues after the last look. */
    idleMs?: number
    /** How often the question is asked again while browsing. */
    queryEveryMs?: number
  }> = {}
): LanBrowser {
  const open = input.open ?? openSystemLanSocket
  const now = input.now ?? Date.now
  const setTimer = input.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    input.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>))
  const idleMs = input.idleMs ?? 60_000
  const queryEveryMs = input.queryEveryMs ?? 5_000
  const instances = new Map<string, Instance>()
  const addresses = new Map<string, Map<string, number>>()
  let socket: LanSocket | undefined
  let opening: Promise<void> | undefined
  let status: NearbyMachines['status'] = 'starting'
  let reason: string | undefined
  let lastLook = 0
  let timer: unknown
  let queryId = 1

  const learn = (record: DnsRecord) => {
    const expiresAt = now() + Math.min(record.ttl, ADVERT_TTL_S) * 1_000
    if (record.type === TYPE_PTR) {
      if (record.name !== ADEA_PAIR_SERVICE || !record.target.endsWith(`.${ADEA_PAIR_SERVICE}`))
        return
      if (record.ttl === 0) {
        instances.delete(record.target)
        return
      }
      if (!instances.has(record.target) && instances.size >= MAX_NEARBY * 2) return
      const instance = instances.get(record.target) ?? { expiresAt }
      instance.expiresAt = expiresAt
      instances.set(record.target, instance)
      return
    }
    const instance = instances.get(record.name)
    if (record.type === TYPE_SRV && instance) {
      instance.port = record.port
      instance.target = record.target
      instance.srvExpiresAt = record.ttl === 0 ? 0 : expiresAt
    } else if (record.type === TYPE_TXT && instance) {
      instance.attributes = txtAttributes(record.entries)
      instance.txtExpiresAt = record.ttl === 0 ? 0 : expiresAt
    } else if (record.type === TYPE_A || record.type === TYPE_AAAA) {
      if (!record.name.endsWith('.local')) return
      const known = addresses.get(record.name) ?? new Map<string, number>()
      if (record.ttl === 0) known.delete(record.address)
      else if (known.size < 8 || known.has(record.address)) known.set(record.address, expiresAt)
      if (addresses.size < MAX_NEARBY * 4 || addresses.has(record.name))
        addresses.set(record.name, known)
    }
  }

  const ask = async () => {
    if (!socket) return
    queryId = (queryId % 0xffff) + 1
    try {
      await socket.send(
        encodeMessage({
          id: queryId,
          response: false,
          questions: [{ name: ADEA_PAIR_SERVICE, type: TYPE_PTR }],
        }),
        MDNS_PORT,
        MDNS_IPV4
      )
      status = 'on'
      reason = undefined
    } catch (error) {
      status = 'unavailable'
      reason = describeFailure(error)
      close()
    }
  }

  const close = () => {
    socket?.close()
    socket = undefined
    if (timer !== undefined) clearTimer(timer)
    timer = undefined
  }

  const tick = () => {
    timer = undefined
    if (!socket) return
    if (now() - lastLook > idleMs) {
      close()
      status = 'starting'
      return
    }
    void ask()
    timer = setTimer(tick, queryEveryMs)
  }

  const start = () => {
    if (socket || opening) return
    opening = open('browse')
      .then((opened) => {
        socket = opened
        opened.onMessage((packet) => {
          const message = decodeMessage(packet)
          if (!message?.response) return
          // PTRs first, so the SRV and TXT in the same answer find their instance.
          const records = message.records.toSorted(
            (left, right) => Number(right.type === TYPE_PTR) - Number(left.type === TYPE_PTR)
          )
          for (const record of records) learn(record)
        })
        void ask()
        timer = setTimer(tick, queryEveryMs)
      })
      .catch((error: unknown) => {
        status = 'unavailable'
        reason = describeFailure(error)
      })
      .finally(() => {
        opening = undefined
      })
  }

  return {
    snapshot() {
      lastLook = now()
      start()
      return {
        status,
        ...(status === 'unavailable' && reason ? { reason } : {}),
        items: status === 'unavailable' ? [] : nearbyFromRecords({ instances, addresses }, now()),
        observedAt: new Date(now()).toISOString(),
      }
    },
    stop: close,
  }
}

/** A short reason a person can act on, never a stack or a path. */
function describeFailure(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'EADDRNOTAVAIL')
    return 'This network does not allow local discovery.'
  if (code === 'EACCES' || code === 'EPERM') return 'Local network access is not allowed for ADEA.'
  return 'Local discovery is not available here.'
}
