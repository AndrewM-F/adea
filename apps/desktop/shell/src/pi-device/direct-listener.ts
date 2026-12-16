// `adea serve --listen`: the one network listener Adea opens, and only when asked. It serves direct
// pairing (direct-pairing.ts) and stands in for Adea's relay: sealed envelopes from paired
// sessions go to the loopback Pi host unchanged, exactly as relay-client.ts hands it relay frames.
// It never opens an envelope or judges a sender; the host verifies every envelope against the
// keyring this machine signed.
//
// It accepts eight routes and nothing else: the three pairing steps (only while a code is live), a
// read of the signed keyring, a paired session's read of its content key wraps (each sealed to that
// session and signed here, direct-content-keys.ts), the envelope route, a paired session's offer
// to be controlled back (direct-reverse-offer.ts), and the Dev route (direct-dev.ts, adea#315):
// sealed requests for this machine's Dev Runtime, each checked against this machine's grant for its
// sender. Before an envelope is forwarded, this machine's own grants (control-gate.ts) may refuse
// its sender: a `view` grant or a revoked one never reaches the host. No keyring upload (the
// keyring is made here), no files, no shell. Every body is capped before it is read, each address is
// rate limited per route kind, and no body is ever logged.
//
// The transport is plain HTTP on purpose. What it carries is already sealed and signed end to
// end, the same as through Adea's relay, and pairing runs CPace, which is safe over an open channel:
// a party without the code can neither pair nor swap the keys CI binds. What plain HTTP does show an
// observer on the path is metadata (sizes and timing), which is why the listener binds the
// Tailscale address by default, where WireGuard already encrypts the path.
import { existsSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

import type { AuthorizedSenderKeyring } from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  DIRECT_CONTENT_KEYS_PATH,
  DIRECT_KEYRING_PATH,
  DIRECT_SESSION_KEY_ID,
  DIRECT_PAIR_CONFIRM_PATH,
  DIRECT_PAIR_HELLO_PATH,
  DIRECT_PAIR_MAX_BODY,
  DIRECT_PAIR_SHARE_PATH,
} from '../../../../../packages/types/src/direct-pair'
import {
  PI_DEVICE_RELAY_HOST_ENVELOPES_PATH,
  PI_DEVICE_RELAY_HOST_KEYRING_PATH,
  PI_DEVICE_RELAY_MAX_ENVELOPE,
  PI_DEVICE_RELAY_TIMEOUT_MS,
} from '../../../../../packages/types/src/pi-device-relay'
import type { ControlGate } from './control-gate'
import {
  DIRECT_PEER_HARNESS_TIMEOUT_MS,
  PEER_DEV_MAX_ENVELOPE,
  PEER_DEV_PATH,
} from '../../../../../packages/types/src/peer-dev'
import type { DirectDevHandler } from './direct-dev'
import { peerNetwork, type DirectPairing } from './direct-pairing'
import { DIRECT_REVERSE_OFFER_PATH } from './direct-reverse-offer'

/** Which addresses `--listen` binds: the Tailscale one by default. */
export type DirectListenScope = 'tailscale' | 'lan' | 'all'

export const DIRECT_LISTEN_DEFAULT_PORT = 3290
/** Pairing requests one address may send a minute. */
const PAIR_REQUESTS_PER_MINUTE = 20
/** Envelopes and keyring reads one address may send a minute. */
const RELAY_REQUESTS_PER_MINUTE = 600
/** Envelopes forwarded at once, as relay-client.ts allows. */
const MAX_IN_FLIGHT = 32
/**
 * Dev requests one address may send a minute: a terminal read waits up to 1.5 s for output, so an
 * attached terminal costs about one a second while idle and a few while busy.
 */
const DEV_REQUESTS_PER_MINUTE = 900
/** Dev requests answered at once, all addresses together. */
const MAX_DEV_IN_FLIGHT = 16
/** Requests one address may have open at once, reading or forwarding. */
const MAX_OPEN_PER_ADDRESS = 4
/**
 * Dev requests one address may have open at once, counted apart from the others: each attached
 * terminal keeps one read waiting, and pairing or relay requests must never queue behind them.
 */
const MAX_DEV_OPEN_PER_ADDRESS = 8
/**
 * Envelope bytes all requests together may be reading at once, and one address's share of it:
 * a little over one largest envelope, so filling the whole budget takes 16 addresses.
 */
const MAX_READING_BYTES = 32 * 1024 * 1024
const MAX_READING_BYTES_PER_ADDRESS = 2 * 1024 * 1024
/** How long a request may take to send its whole body, however slowly it trickles. */
const BODY_DEADLINE_MS = 10_000
/** How long a body may go with no bytes at all. */
const BODY_IDLE_MS = 2_000
/**
 * After the first second, an envelope body must have arrived at least this fast on average, or
 * be complete. Pairing bodies are a few KiB and rely on the idle gap and the deadline alone.
 */
const BODY_MIN_BYTES_PER_SECOND = 64 * 1024
/** Addresses the rate limiter tracks; past this the oldest are forgotten. */
const MAX_TRACKED_ADDRESSES = 1_024
/** How long the host is trusted to hold the keyring last handed to it before it is sent again. */
const KEYRING_REFRESH_MS = 30_000

type Interfaces = ReturnType<typeof networkInterfaces>

function ipv4(value: string): number[] | undefined {
  const parts = value.split('.').map(Number)
  return parts.length === 4 &&
    parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : undefined
}

/** 100.64.0.0/10, the shared address space Tailscale assigns. */
export function isTailscaleAddress(address: string): boolean {
  const parts = ipv4(address)
  return parts !== undefined && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127
}

/** RFC 1918 private IPv4. */
export function isLanAddress(address: string): boolean {
  const parts = ipv4(address)
  if (!parts) return false
  const [a, b] = parts as [number, number]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

/**
 * Interfaces only Tailscale creates: `tailscale0` on Linux, `Tailscale` on Windows. On macOS it
 * uses a `utunN` interface, a name every VPN shares, so there the address must be one the
 * Tailscale command line itself reports.
 */
const TAILSCALE_INTERFACE = /^(?:tailscale\d*|Tailscale)$/i
/** Container bridges, VM networks and other tunnels, which are never the LAN a person means. */
const VIRTUAL_INTERFACE =
  /^(?:docker|br-|veth|virbr|cni|flannel|cali|vmnet|vboxnet|utun|tailscale|zt|wg|tun|lxc|lxd|podman|bridge)/i

export type DirectListenAddresses = Readonly<{
  hostname: string
  advertised: string[]
  /** `all` also binds addresses that are neither private nor Tailscale (a public IP). */
  exposesPublic: boolean
}>

/** An RFC 1918 address on an interface that is not a container bridge, VM network or tunnel. */
const isLan = ({ name, address }: { name: string; address: string }) =>
  isLanAddress(address) && !VIRTUAL_INTERFACE.test(name)

/**
 * The address `--listen` binds and the addresses an invite lists. `tailnet` is what
 * `tailscale ip -4` reports, or undefined when the command line is missing or does not answer.
 *
 * - `tailscale` binds this machine's Tailscale address. The 100.64.0.0/10 range is also
 *   carrier-grade NAT, Cloudflare WARP and other VPNs, so an address counts only when the
 *   Tailscale command line reports it, or, without it, when it sits on an interface only
 *   Tailscale creates. Two candidates are refused rather than guessed between.
 * - `lan` binds the first RFC 1918 address of a physical-looking interface (container bridges,
 *   VM networks and tunnels are skipped).
 * - `all` binds every interface. Its invite lists only those LAN and Tailscale addresses, and
 *   `exposesPublic` says when a public address is bound too, for serve to warn.
 *
 * Throws when the scope has no address on this machine.
 */
export function directListenAddresses(
  scope: DirectListenScope,
  interfaces: Interfaces = networkInterfaces(),
  tailnet?: readonly string[]
): DirectListenAddresses {
  const entries = Object.keys(interfaces)
    .toSorted()
    .flatMap((name) =>
      (interfaces[name] ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map((entry) => ({ name, address: entry.address }))
    )
  const isTailnet = ({ name, address }: { name: string; address: string }) =>
    isTailscaleAddress(address) &&
    (tailnet ? tailnet.includes(address) : TAILSCALE_INTERFACE.test(name))
  if (scope === 'all') {
    if (entries.length === 0) throw new Error('this machine has no network address to listen on')
    return {
      hostname: '0.0.0.0',
      advertised: [
        ...new Set(entries.filter((e) => isLan(e) || isTailnet(e)).map((e) => e.address)),
      ],
      // A 100.64/10 address Tailscale did not confirm is carrier-grade NAT, reachable by
      // other subscribers, so it counts as public.
      exposesPublic: entries.some((e) => !isLanAddress(e.address) && !isTailnet(e)),
    }
  }
  if (scope === 'tailscale') {
    const found = [...new Set(entries.filter(isTailnet).map(({ address }) => address))]
    if (found.length === 0)
      throw new Error(
        tailnet === undefined && entries.some((e) => /^utun\d+$/.test(e.name))
          ? 'could not confirm the Tailscale address: the tailscale command did not answer; start Tailscale, or use --listen=lan'
          : 'this machine has no Tailscale address: start Tailscale, or use --listen=lan'
      )
    if (found.length > 1)
      throw new Error(
        `more than one interface looks like Tailscale (${found.join(', ')}); stop the other tunnel or use --listen=lan`
      )
    return { hostname: found[0]!, advertised: [found[0]!], exposesPublic: false }
  }
  const match = entries.find(isLan)
  if (!match)
    throw new Error(
      'this machine has no private LAN address: use --listen (Tailscale) or --listen=all'
    )
  return { hostname: match.address, advertised: [match.address], exposesPublic: false }
}

/** Where the Tailscale command line lives: on PATH, or inside the macOS app. */
function tailscaleCommand(): string | undefined {
  const onPath = Bun.which('tailscale')
  if (onPath) return onPath
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  return existsSync(app) ? app : undefined
}

/** `tailscale ip -4`: this machine's own tailnet addresses, or undefined without an answer. */
export function readTailnetAddresses(): string[] | undefined {
  const command = tailscaleCommand()
  if (!command) return undefined
  try {
    const result = Bun.spawnSync([command, 'ip', '-4'], {
      stdout: 'pipe',
      stderr: 'ignore',
      stdin: 'ignore',
      timeout: 3_000,
    })
    if (result.exitCode !== 0) return undefined
    const addresses = result.stdout
      .toString()
      .split(/\s+/)
      .filter((line) => isTailscaleAddress(line))
    return addresses.length > 0 ? addresses : undefined
  } catch {
    return undefined
  }
}

/** The running Pi host the listener forwards to, while it is device-local and ready. */
export type DirectListenerHost = Readonly<{
  hostOrigin: string
  ready: () => boolean
  recheck: () => void
}>

export type DirectListenerOptions = Readonly<{
  pairing: DirectPairing
  /** The device-local host, or undefined while there is none (signed in, or not started). */
  host: () => DirectListenerHost | undefined
  /** Whether the device is serving a direct keyring when no device-local Pi host is running. */
  keyringAvailable?: () => boolean
  /** The newest signed direct keyring. */
  keyring: () => Promise<AuthorizedSenderKeyring>
  /**
   * One paired session's content key wraps (direct-content-keys.ts), or undefined when the keyring
   * does not list it as approved. Absent: content keys are not served.
   */
  contentKeyWraps?: (recipientKeyId: string) => Promise<readonly unknown[] | undefined>
  /** Serializes keyring changes with forwards: a forward waits for any change already queued. */
  barrier: () => Promise<unknown>
  /** This machine's grants: a refusal answers the sender and nothing reaches the host. */
  gate?: ControlGate
  /**
   * A paired session's offer to let this machine control it back. Absent: the route answers 404.
   * It answers at once; the person decides later.
   */
  reverseOffer?: (body: unknown) => Promise<{ status: number; body: unknown }>
  /**
   * Dev requests from paired sessions (direct-dev.ts). Absent: the route answers 404. It opens the
   * envelope, checks the grant and answers sealed.
   */
  dev?: DirectDevHandler
  /** The host refused the direct keyring at this revision: it holds a newer one. */
  onKeyringRefused?: (revision: number) => void
  fetchImpl?: typeof fetch
  now?: () => number
}>

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })

const refused = (status: number, code: string, headers?: Record<string, string>) =>
  json(status, { code }, headers)

/** A fixed-window counter per address and route kind, forgetting the oldest past the cap. */
function createLimiter(now: () => number) {
  const windows = new Map<string, { start: number; count: number }>()
  return (key: string, limit: number): boolean => {
    const at = now()
    let window = windows.get(key)
    if (!window || at - window.start >= 60_000) {
      windows.delete(key)
      if (windows.size >= MAX_TRACKED_ADDRESSES) windows.delete(windows.keys().next().value!)
      window = { start: at, count: 0 }
      windows.set(key, window)
    }
    window.count += 1
    return window.count <= limit
  }
}

/** Envelope bytes being read now: in all, and by each network (see `peerNetwork`). */
type ReadingBudget = { total: number; byAddress: Map<string, number> }

/** Why a body was not read: longer than allowed, no room to read it now, or slow or not text. */
type BodyRefusal = 'too_large' | 'busy' | 'invalid'

/**
 * Reads a body no longer than `limit` bytes, or says why not. A body must finish within
 * BODY_DEADLINE_MS and may go BODY_IDLE_MS with nothing. Envelope bodies (those with a
 * `budget`) must also keep up BODY_MIN_BYTES_PER_SECOND after their first second, counted up to
 * their declared length, so a peer cannot hold a reader open by trickling, and count against
 * `budget`: one network may not hold more than its share of the bytes all readers hold.
 */
async function boundedText(
  request: Request,
  limit: number,
  budget?: Readonly<{ reading: ReadingBudget; address: string }>
): Promise<{ text: string } | { refused: BodyRefusal }> {
  const declared = Number(request.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > limit) return { refused: 'too_large' }
  const reader = request.body?.getReader()
  if (!reader) return { text: '' }
  const chunks: Uint8Array[] = []
  let total = 0
  const started = Date.now()
  const take = (bytes: number) => {
    if (!budget) return true
    const held = budget.reading.byAddress.get(budget.address) ?? 0
    if (
      held + bytes > MAX_READING_BYTES_PER_ADDRESS ||
      budget.reading.total + bytes > MAX_READING_BYTES
    )
      return false
    budget.reading.total += bytes
    budget.reading.byAddress.set(budget.address, held + bytes)
    return true
  }
  const release = () => {
    if (!budget || total === 0) return
    budget.reading.total -= total
    const left = (budget.reading.byAddress.get(budget.address) ?? total) - total
    if (left <= 0) budget.reading.byAddress.delete(budget.address)
    else budget.reading.byAddress.set(budget.address, left)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = () =>
    new Promise<'late'>((resolve) => {
      const left = BODY_DEADLINE_MS - (Date.now() - started)
      timer = setTimeout(() => resolve('late'), Math.max(0, Math.min(BODY_IDLE_MS, left)))
    })
  const stop = async (reason: BodyRefusal) => {
    await reader.cancel().catch(() => undefined)
    return { refused: reason }
  }
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), late()])
      clearTimeout(timer)
      if (next === 'late') return await stop('invalid')
      if (next.done) break
      if (total + next.value.byteLength > limit) return await stop('too_large')
      if (!take(next.value.byteLength)) return await stop('busy')
      total += next.value.byteLength
      chunks.push(next.value)
      const elapsed = Date.now() - started
      const expected = Math.min(
        ((elapsed - 1_000) * BODY_MIN_BYTES_PER_SECOND) / 1_000,
        Number.isFinite(declared) ? declared : limit
      )
      if (budget && total < expected) return await stop('invalid')
    }
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) }
  } catch {
    return { refused: 'invalid' }
  } finally {
    clearTimeout(timer)
    release()
  }
}

/** What a refused body answers: 413 only when it is too large, 503 to retry when the listener is full. */
function bodyRefused(refusal: BodyRefusal, tooLarge: string): Response {
  if (refusal === 'too_large') return refused(413, tooLarge)
  if (refusal === 'busy') return refused(503, 'RELAY_DEVICE_BUSY', { 'retry-after': '1' })
  return refused(400, 'BODY_INVALID')
}

/**
 * The listener's request handler, apart from the socket, so tests drive it directly. `address` is
 * the peer address the rate limiter keys on.
 */
export function createDirectListenerHandler(options: DirectListenerOptions) {
  const now = options.now ?? Date.now
  const fetchImpl = options.fetchImpl ?? fetch
  const allow = createLimiter(now)
  let inFlight = 0
  let devInFlight = 0
  const reading: ReadingBudget = { total: 0, byAddress: new Map() }
  const open = new Map<string, number>()
  let handed: { hostOrigin: string; revision: number; at: number } | undefined

  // Hands the host the newest direct keyring when it may not hold it: a new host, a new
  // revision, or a while since. A host that refuses it (400: it holds a newer revision, so this
  // machine's file was deleted or rolled back) is not forwarded to: a revocation that the newer
  // revision lacks must never be silently skipped.
  const ensureKeyring = async (host: DirectListenerHost) => {
    const keyring = await options.keyring()
    if (
      handed?.hostOrigin === host.hostOrigin &&
      handed.revision === keyring.revision &&
      now() - handed.at < KEYRING_REFRESH_MS
    )
      return true
    const response = await fetchImpl(new URL(PI_DEVICE_RELAY_HOST_KEYRING_PATH, host.hostOrigin), {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(keyring),
      redirect: 'manual',
      signal: AbortSignal.timeout(5_000),
    })
    await response.body?.cancel().catch(() => undefined)
    if (!response.ok) {
      if (response.status === 400) options.onKeyringRefused?.(keyring.revision)
      return false
    }
    handed = { hostOrigin: host.hostOrigin, revision: keyring.revision, at: now() }
    return true
  }

  const forward = async (request: Request, address: string): Promise<Response> => {
    const host = options.host()
    if (!host?.ready()) return refused(503, 'RELAY_DEVICE_OFFLINE')
    if (inFlight >= MAX_IN_FLIGHT) return refused(503, 'RELAY_DEVICE_BUSY')
    // Reading is bounded by the byte budget and the upload rate; a forward slot is taken only
    // once the whole body is here, so slow uploads cannot hold the slots.
    const read = await boundedText(request, PI_DEVICE_RELAY_MAX_ENVELOPE, {
      reading,
      address: peerNetwork(address),
    })
    if ('refused' in read) return bodyRefused(read.refused, 'RELAY_ENVELOPE_TOO_LARGE')
    if (inFlight >= MAX_IN_FLIGHT) return refused(503, 'RELAY_DEVICE_BUSY')
    const text = read.text
    inFlight += 1
    try {
      // A forward that follows a revocation reaches the host only after the revoking keyring.
      await options.barrier()
      if (options.gate) {
        let refusal
        try {
          refusal = await options.gate(text)
        } catch {
          return refused(503, 'CONTROL_GRANTS_UNAVAILABLE')
        }
        if (refusal) return refused(refusal.status, refusal.code)
      }
      if (!(await ensureKeyring(host))) return refused(503, 'RELAY_DEVICE_OFFLINE')
      const answer = await fetchImpl(
        new URL(PI_DEVICE_RELAY_HOST_ENVELOPES_PATH, host.hostOrigin),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: text,
          redirect: 'manual',
          signal: AbortSignal.timeout(PI_DEVICE_RELAY_TIMEOUT_MS - 500),
        }
      )
      const body = await answer.text()
      if (body.length > PI_DEVICE_RELAY_MAX_ENVELOPE || answer.status < 200 || answer.status > 599)
        return refused(502, 'RELAY_UNAVAILABLE')
      if (answer.status >= 500) host.recheck()
      return new Response(body, {
        status: answer.status,
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          ...(answer.headers.get('retry-after')
            ? { 'retry-after': answer.headers.get('retry-after')! }
            : {}),
        },
      })
    } catch {
      host.recheck()
      return refused(502, 'RELAY_UNAVAILABLE')
    } finally {
      inFlight -= 1
    }
  }

  const devRequest = async (
    request: Request,
    address: string,
    extendHarnessDeadline?: () => void
  ): Promise<Response> => {
    if (devInFlight >= MAX_DEV_IN_FLIGHT)
      return refused(503, 'RELAY_DEVICE_BUSY', { 'retry-after': '1' })
    const read = await boundedText(request, PEER_DEV_MAX_ENVELOPE, {
      reading,
      address: peerNetwork(address),
    })
    if ('refused' in read) return bodyRefused(read.refused, 'PEER_DEV_TOO_LARGE')
    if (devInFlight >= MAX_DEV_IN_FLIGHT)
      return refused(503, 'RELAY_DEVICE_BUSY', { 'retry-after': '1' })
    devInFlight += 1
    try {
      // A request that follows a revocation is checked against the revoking keyring and grants.
      await options.barrier()
      const answer = await options.dev!(read.text, extendHarnessDeadline)
      return json(answer.status, answer.body)
    } catch {
      return refused(502, 'RELAY_UNAVAILABLE')
    } finally {
      devInFlight -= 1
    }
  }

  const pairStep = async (
    request: Request,
    step: (
      body: unknown
    ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown }
  ): Promise<Response> => {
    if (!options.pairing.open()) return refused(404, 'DIRECT_PAIR_CLOSED')
    // Pairing bodies are a few KiB and capped per address; they never wait on envelope bytes.
    const read = await boundedText(request, DIRECT_PAIR_MAX_BODY)
    if ('refused' in read) return bodyRefused(read.refused, 'DIRECT_PAIR_TOO_LARGE')
    let body: unknown
    try {
      body = JSON.parse(read.text)
    } catch {
      return refused(400, 'DIRECT_PAIR_INVALID')
    }
    const answer = await step(body)
    return json(answer.status, answer.body)
  }

  const route = async (
    request: Request,
    address: string,
    extendHarnessDeadline?: () => void
  ): Promise<Response> => {
    const { pathname } = new URL(request.url)
    const pairing =
      pathname === DIRECT_PAIR_HELLO_PATH ||
      pathname === DIRECT_PAIR_SHARE_PATH ||
      pathname === DIRECT_PAIR_CONFIRM_PATH
    const contentKeys =
      options.contentKeyWraps !== undefined && pathname.startsWith(DIRECT_CONTENT_KEYS_PATH)
    const offer = options.reverseOffer !== undefined && pathname === DIRECT_REVERSE_OFFER_PATH
    const dev = options.dev !== undefined && pathname === PEER_DEV_PATH
    const relay =
      pathname === PI_DEVICE_RELAY_HOST_ENVELOPES_PATH ||
      pathname === DIRECT_KEYRING_PATH ||
      contentKeys
    if (!pairing && !relay && !offer && !dev) return refused(404, 'NOT_FOUND')
    // Adea's own clients never send an Origin; a web page always does (DNS rebinding included).
    if (request.headers.has('origin')) return refused(403, 'ORIGIN_REFUSED')
    const kind = pairing || offer ? 'pair' : dev ? 'dev' : 'relay'
    const limit =
      kind === 'pair'
        ? PAIR_REQUESTS_PER_MINUTE
        : kind === 'dev'
          ? DEV_REQUESTS_PER_MINUTE
          : RELAY_REQUESTS_PER_MINUTE
    if (!allow(`${kind} ${address}`, limit))
      return refused(429, 'RATE_LIMITED', { 'retry-after': '60' })
    if (pathname === DIRECT_KEYRING_PATH) {
      if (request.method !== 'GET') return refused(405, 'METHOD_NOT_ALLOWED')
      if (!(options.keyringAvailable?.() ?? options.host()))
        return refused(503, 'RELAY_DEVICE_OFFLINE')
      try {
        return json(200, { keyring: await options.keyring() })
      } catch {
        return refused(503, 'RELAY_KEYRING_UNAVAILABLE')
      }
    }
    if (contentKeys) {
      if (request.method !== 'GET') return refused(405, 'METHOD_NOT_ALLOWED')
      const keyId = pathname.slice(DIRECT_CONTENT_KEYS_PATH.length)
      if (!DIRECT_SESSION_KEY_ID.test(keyId)) return refused(404, 'NOT_FOUND')
      if (!options.host()) return refused(503, 'RELAY_DEVICE_OFFLINE')
      try {
        // A read that follows a revocation is answered from the revoking keyring.
        await options.barrier()
        const wraps = await options.contentKeyWraps!(keyId)
        // An unknown or revoked key reads as an empty list, like Adea's own route.
        return json(200, { wraps: wraps ?? [] })
      } catch {
        return refused(503, 'RELAY_CONTENT_KEYS_UNAVAILABLE')
      }
    }
    if (request.method !== 'POST') return refused(405, 'METHOD_NOT_ALLOWED')
    if (pathname === PI_DEVICE_RELAY_HOST_ENVELOPES_PATH) return forward(request, address)
    if (dev) return devRequest(request, address, extendHarnessDeadline)
    if (offer) {
      const read = await boundedText(request, DIRECT_PAIR_MAX_BODY)
      if ('refused' in read) return bodyRefused(read.refused, 'DIRECT_PAIR_TOO_LARGE')
      let body: unknown
      try {
        body = JSON.parse(read.text)
      } catch {
        return refused(400, 'DIRECT_REVERSE_OFFER_INVALID')
      }
      // An offer that follows a revocation is checked against the revoking keyring.
      await options.barrier()
      const answer = await options.reverseOffer!(body)
      return json(answer.status, answer.body)
    }
    if (pathname === DIRECT_PAIR_HELLO_PATH)
      return pairStep(request, (body) => options.pairing.hello(body, address))
    if (pathname === DIRECT_PAIR_SHARE_PATH)
      return pairStep(request, (body) => options.pairing.share(body, address))
    return pairStep(request, (body) => options.pairing.confirm(body, address))
  }

  const devOpen = new Map<string, number>()
  return async (
    request: Request,
    address: string,
    extendHarnessDeadline?: () => void
  ): Promise<Response> => {
    const dev = options.dev !== undefined && new URL(request.url).pathname === PEER_DEV_PATH
    const counts = dev ? devOpen : open
    const held = counts.get(address) ?? 0
    if (held >= (dev ? MAX_DEV_OPEN_PER_ADDRESS : MAX_OPEN_PER_ADDRESS))
      return refused(429, 'RATE_LIMITED', { 'retry-after': '5' })
    if (held === 0 && counts.size >= MAX_TRACKED_ADDRESSES) return refused(503, 'RELAY_DEVICE_BUSY')
    counts.set(address, held + 1)
    try {
      return await route(request, address, extendHarnessDeadline)
    } finally {
      const left = (counts.get(address) ?? 1) - 1
      if (left === 0) counts.delete(address)
      else counts.set(address, left)
    }
  }
}

export type DirectListener = Readonly<{
  hostname: string
  port: number
  advertised: readonly string[]
  /** `--listen=all` also bound a public address. */
  exposesPublic: boolean
  stop(): void
}>

/**
 * Binds the listener. It prefers DIRECT_LISTEN_DEFAULT_PORT and takes any free port when that one
 * is busy; the invite carries the port either way.
 */
export function startDirectListener(
  options: DirectListenerOptions &
    Readonly<{
      scope: DirectListenScope
      port?: number
      interfaces?: Interfaces
      tailnet?: readonly string[]
    }>
): DirectListener {
  const { hostname, advertised, exposesPublic } = directListenAddresses(
    options.scope,
    options.interfaces,
    options.interfaces ? options.tailnet : (options.tailnet ?? readTailnetAddresses())
  )
  const handle = createDirectListenerHandler(options)
  let hosts = new Set<string>()
  const serve = (port: number) =>
    Bun.serve({
      hostname,
      port,
      // Bun refuses a larger body before the handler runs; the handler checks again as it reads.
      maxRequestBodySize: PI_DEVICE_RELAY_MAX_ENVELOPE,
      idleTimeout: 15,
      fetch: (request, server) =>
        // Only the advertised `ip:port` names: a rebound DNS name never matches.
        hosts.has(request.headers.get('host') ?? '')
          ? handle(request, server.requestIP(request)?.address ?? 'unknown', () => {
              // The caller's deadline wins. Extend idle only after the sealed operation and grant
              // have passed checks, so unauthenticated requests keep the normal receive timeout.
              server.timeout(request, DIRECT_PEER_HARNESS_TIMEOUT_MS / 1000 + 5)
            })
          : refused(421, 'HOST_REFUSED'),
      error: () => refused(500, 'INTERNAL'),
    })
  let server: ReturnType<typeof serve>
  try {
    server = serve(options.port ?? DIRECT_LISTEN_DEFAULT_PORT)
  } catch (error) {
    if (options.port !== undefined) throw error
    server = serve(0)
  }
  const port = server.port!
  hosts = new Set(advertised.flatMap((address) => [`${address}:${port}`, address]))
  return {
    hostname,
    port,
    advertised: advertised.map((address) => `${address}:${port}`),
    exposesPublic,
    stop: () => void server.stop(true),
  }
}
