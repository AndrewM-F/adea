// The loopback hop between this machine's `adea serve --listen` and its Adea app (adea#315).
// Serve owns the network listener and the direct keyring, so it opens each Dev request and checks
// the sender's grant (direct-dev.ts). The Dev Runtime, its projects, sessions and terminals, lives
// in the app. Serve hands each admitted request to the app over this bridge and seals the answer.
//
// The app listens on 127.0.0.1 only, on a port the OS picks, and writes the port, its pid and a
// fresh 32-byte key to an owner-only file in serve's data directory (the folder the app already
// shares with serve for grants and pairing codes). The key never crosses the socket: whatever
// listens on that port has to prove it holds it before serve sends anything, so a process that
// took the port after the app died (a stale file) learns nothing and cannot answer (round-2 N1):
//
//   1. Serve checks that the file's pid is alive, then sends a fresh nonce to `/challenge`.
//   2. The app answers its own fresh nonce and HMAC(key, "app", serve nonce, app nonce).
//   3. Serve sends the request with HMAC(key, "serve", app nonce, body); the app takes each app
//      nonce once, within ten seconds.
//   4. The app's answer carries HMAC(key, "answer", app nonce, serve nonce, body), which serve
//      checks before it seals and signs the answer as this machine.
//
// The app removes the file when it stops. No body is ever logged. The app checks the request
// again on its side (operation list, tier against the caller's access) so the bridge never widens
// what serve admitted.
import { machinePid, signalHostProcess } from '../flatpak-host'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  DIRECT_PEER_HARNESS_TIMEOUT_MS,
  PEER_DEV_MAX_ENVELOPE,
  directPeerUsesHarnessTimeout,
  isPeerDevRead,
  parsePeerDevRequest,
  peerAccessAllows,
  peerDevTier,
} from '../../../../../packages/types/src/peer-dev'
import { writeFileDurably } from '../durable-file'
import type { PeerDevCaller, PeerDevHost } from './direct-dev'

const BRIDGE_PATH = '/v1/peer-dev'
const CHALLENGE_PATH = '/v1/peer-dev/challenge'
const PURPOSE = 'adea-peer-dev-bridge/1'
const MAC_HEADER = 'x-adea-bridge-mac'
const NONCE_HEADER = 'x-adea-bridge-nonce'
const FILE_MAX_BYTES = 1_024
/** How long serve waits for the app's answer: under the client's relay timeout. */
const BRIDGE_TIMEOUT_MS = 9_000
/** How long an app nonce from a challenge stays usable, and how many may wait at once. */
const NONCE_TTL_MS = 10_000
const MAX_PENDING_NONCES = 64
const NONCE = /^[A-Za-z0-9_-]{43}$/

/** Where the app tells serve how to reach it. */
export function peerDevBridgePath(serveDataDir: string): string {
  return join(serveDataDir, 'components', 'machines', 'dev-bridge.json')
}

type BridgeFile = Readonly<{ v: 2; port: number; key: string; pid: number }>

function readBridgeFile(path: string): BridgeFile | undefined {
  try {
    if (statSync(path).size > FILE_MAX_BYTES) return undefined
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<BridgeFile> | null
    if (
      value?.v !== 2 ||
      typeof value.port !== 'number' ||
      !Number.isInteger(value.port) ||
      value.port < 1 ||
      value.port > 65_535 ||
      typeof value.key !== 'string' ||
      !NONCE.test(value.key) ||
      typeof value.pid !== 'number' ||
      !Number.isInteger(value.pid) ||
      value.pid < 1
    )
      return undefined
    return value as BridgeFile
  } catch {
    return undefined
  }
}

/** Whether the process that wrote the file still runs (and is one this user may signal). */
export function bridgeProcessAlive(pid: number): boolean {
  try {
    signalHostProcess(pid, 0)
    return true
  } catch {
    // ESRCH: gone. EPERM: a process of another user now has that pid, so not the app.
    return false
  }
}

function mac(key: string, ...parts: string[]): string {
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update([PURPOSE, ...parts].join('\0'))
    .digest('base64url')
}

function sameMac(given: string | null, expected: string): boolean {
  if (!given) return false
  const left = Buffer.from(given)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function parseCaller(value: unknown): PeerDevCaller | undefined {
  const item = value as Record<string, unknown> | null
  if (typeof item !== 'object' || item === null) return undefined
  if (typeof item.peerId !== 'string' || item.peerId.length > 256) return undefined
  if (typeof item.peerLabel !== 'string' || item.peerLabel.length > 128) return undefined
  if (
    item.peerCode !== undefined &&
    (typeof item.peerCode !== 'string' || item.peerCode.length > 128)
  )
    return undefined
  if (item.access !== 'full' && item.access !== 'view') return undefined
  return {
    peerId: item.peerId,
    peerLabel: item.peerLabel,
    ...(typeof item.peerCode === 'string' ? { peerCode: item.peerCode } : {}),
    access: item.access,
    ...(item.own === true ? { own: true } : {}),
  }
}

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  })

export type PeerDevBridge = Readonly<{ port: number; stop(): void }>

/** The app's side: serves admitted requests to `host` until stopped. */
export function startPeerDevBridge(
  input: Readonly<{ serveDataDir: string; host: PeerDevHost; now?: () => number }>
): PeerDevBridge {
  const now = input.now ?? Date.now
  const key = randomBytes(32).toString('base64url')
  // App nonce -> (serve nonce, when it was issued).
  const pending = new Map<string, { serveNonce: string; at: number }>()
  const prune = () => {
    for (const [nonce, entry] of pending) if (now() - entry.at > NONCE_TTL_MS) pending.delete(nonce)
  }

  const challenge = async (request: Request) => {
    let serveNonce: unknown
    try {
      serveNonce = ((await request.json()) as { nonce?: unknown } | null)?.nonce
    } catch {
      return reply(400, { code: 'PEER_DEV_INVALID' })
    }
    if (typeof serveNonce !== 'string' || !NONCE.test(serveNonce))
      return reply(400, { code: 'PEER_DEV_INVALID' })
    prune()
    if (pending.size >= MAX_PENDING_NONCES) return reply(503, { code: 'PEER_DEV_HOST_BUSY' })
    const appNonce = randomBytes(32).toString('base64url')
    pending.set(appNonce, { serveNonce, at: now() })
    return reply(200, { nonce: appNonce, proof: mac(key, 'app', serveNonce, appNonce) })
  }

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    maxRequestBodySize: PEER_DEV_MAX_ENVELOPE,
    idleTimeout: 15,
    fetch: async (request, listener) => {
      const { pathname } = new URL(request.url)
      if (pathname !== BRIDGE_PATH && pathname !== CHALLENGE_PATH)
        return reply(404, { code: 'NOT_FOUND' })
      if (request.method !== 'POST') return reply(405, { code: 'METHOD_NOT_ALLOWED' })
      // Serve never sends an Origin; a web page always does.
      if (request.headers.has('origin')) return reply(403, { code: 'ORIGIN_REFUSED' })
      if (pathname === CHALLENGE_PATH) return challenge(request)

      const appNonce = request.headers.get(NONCE_HEADER) ?? ''
      prune()
      const issued = pending.get(appNonce)
      // Each challenge answers one request.
      pending.delete(appNonce)
      let text: string
      try {
        text = await request.text()
      } catch {
        return reply(400, { code: 'PEER_DEV_INVALID' })
      }
      if (!issued || !sameMac(request.headers.get(MAC_HEADER), mac(key, 'serve', appNonce, text)))
        return reply(401, { code: 'UNAUTHORIZED' })
      const answer = (status: number, body: unknown) => {
        const out = JSON.stringify(body)
        return reply(status, out, {
          [MAC_HEADER]: mac(key, 'answer', appNonce, issued.serveNonce, String(status), out),
        })
      }
      if (text.length > PEER_DEV_MAX_ENVELOPE) return answer(413, { code: 'PEER_DEV_TOO_LARGE' })
      let value: { request?: unknown; caller?: unknown } | null
      try {
        value = JSON.parse(text)
      } catch {
        return answer(400, { code: 'PEER_DEV_INVALID' })
      }
      const parsed = parsePeerDevRequest(value?.request)
      const caller = parseCaller(value?.caller)
      if (!parsed || !caller) return answer(400, { code: 'PEER_DEV_INVALID' })
      // Never wider than serve admitted: the tier is checked again here.
      if (!peerAccessAllows(caller.access, peerDevTier(parsed.operation)!))
        return answer(403, { code: 'CONTROL_GRANT_VIEW_ONLY' })
      // The caller's deadline wins, as on the Direct listener.
      if (directPeerUsesHarnessTimeout(parsed))
        listener.timeout(request, DIRECT_PEER_HARNESS_TIMEOUT_MS / 1000 + 5)
      try {
        return answer(200, await input.host(parsed, caller))
      } catch {
        return answer(503, { code: 'PEER_DEV_HOST_OFFLINE' })
      }
    },
    error: () => reply(500, { code: 'INTERNAL' }),
  })
  const path = peerDevBridgePath(input.serveDataDir)
  const port = server.port!
  writeFileDurably(
    path,
    `${JSON.stringify({ v: 2, port, key, pid: machinePid() } satisfies BridgeFile)}\n`,
    { mode: 0o600, directoryMode: 0o700 }
  )
  return {
    port,
    stop() {
      void server.stop(true)
      // Only this app's own file: a newer app may have written its own since.
      if (readBridgeFile(path)?.key === key) rmSync(path, { force: true })
    },
  }
}

const offline = { status: 503, body: { code: 'PEER_DEV_HOST_OFFLINE' } } as const
/** The app had the request and its answer was lost: a change may have run there. */
const outcomeUnknown = { status: 502, body: { code: 'RELAY_OUTCOME_UNKNOWN' } } as const

/** Serve's side: hands one admitted request to the app, or says the app is not running. */
export function createPeerDevBridgeClient(
  input: Readonly<{
    serveDataDir: string
    fetchImpl?: typeof fetch
    /** Whether the file's pid still runs; a test seam. */
    alive?: (pid: number) => boolean
  }>
): PeerDevHost {
  const fetchImpl = input.fetchImpl ?? fetch
  const alive = input.alive ?? bridgeProcessAlive
  const path = peerDevBridgePath(input.serveDataDir)
  return async (request, caller) => {
    const bridge = readBridgeFile(path)
    if (!bridge || !alive(bridge.pid)) return offline
    const base = `http://127.0.0.1:${bridge.port}`
    const signal = AbortSignal.timeout(
      directPeerUsesHarnessTimeout(request)
        ? DIRECT_PEER_HARNESS_TIMEOUT_MS - 1_000
        : BRIDGE_TIMEOUT_MS
    )
    const serveNonce = randomBytes(32).toString('base64url')
    // The listener proves it holds the key before it is sent anything.
    let appNonce: string
    try {
      const response = await fetchImpl(`${base}${CHALLENGE_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nonce: serveNonce }),
        redirect: 'manual',
        signal,
      })
      const value = (await response.json().catch(() => null)) as {
        nonce?: unknown
        proof?: unknown
      } | null
      if (
        response.status !== 200 ||
        typeof value?.nonce !== 'string' ||
        !NONCE.test(value.nonce) ||
        typeof value.proof !== 'string' ||
        !sameMac(value.proof, mac(bridge.key, 'app', serveNonce, value.nonce))
      )
        return offline
      appNonce = value.nonce
    } catch {
      return offline
    }
    const text = JSON.stringify({ request, caller })
    // From here the app may have run it, whatever comes back. A read changed nothing.
    const lost = isPeerDevRead(request.operation) ? offline : outcomeUnknown
    let response: Response
    let answer: string
    try {
      response = await fetchImpl(`${base}${BRIDGE_PATH}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [NONCE_HEADER]: appNonce,
          [MAC_HEADER]: mac(bridge.key, 'serve', appNonce, text),
        },
        body: text,
        redirect: 'manual',
        signal,
      })
      answer = await response.text()
    } catch {
      return lost
    }
    if (answer.length > PEER_DEV_MAX_ENVELOPE * 4)
      return { status: 507, body: { code: 'PEER_DEV_TOO_LARGE' } }
    // Only an answer made with the key is sealed and signed as this machine.
    if (
      !sameMac(
        response.headers.get(MAC_HEADER),
        mac(bridge.key, 'answer', appNonce, serveNonce, String(response.status), answer)
      )
    )
      return { status: 502, body: { code: 'PEER_DEV_HOST_OFFLINE' } }
    let value: { status?: unknown; body?: unknown } | null
    try {
      value = JSON.parse(answer)
    } catch {
      return { status: 502, body: { code: 'PEER_DEV_HOST_OFFLINE' } }
    }
    if (response.status !== 200) return { status: response.status, body: value }
    const status = value?.status
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599)
      return { status: 502, body: { code: 'PEER_DEV_HOST_OFFLINE' } }
    return { status, body: value?.body ?? null }
  }
}
