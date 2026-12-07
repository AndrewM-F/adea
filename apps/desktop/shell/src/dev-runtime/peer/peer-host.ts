// This machine's Dev Runtime answering a machine it paired directly (adea#315). Serve opened the
// request and checked the sender's grant (pi-device/direct-dev.ts); the bridge checked the tier
// again (pi-device/peer-dev-bridge.ts). Here each request runs in this machine's own scope, never
// one the asking machine named, through the authority's in-process lane: scope admission,
// capability derivation, resource and generation checks run exactly as for this machine's own
// window. Terminal output and input go through the peer pump (terminal-pump.ts).
import {
  devOperationDefinitions,
  type DevCommand,
  type DevOperation,
  type DevReply,
  type Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  PEER_TERMINAL_MAX_WRITE_BYTES,
  type PeerDevRequest,
} from '../../../../../../packages/types/src/peer-dev'
import { randomBytes, randomUUID } from 'node:crypto'

import type { PeerDevCaller, PeerDevHost } from '../../pi-device/direct-dev'
import { createPeerTerminalPump, PeerTerminalError, type OpenViewer } from './terminal-pump'

const UINT64 = /^(0|[1-9][0-9]{0,19})$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

type Answer = Readonly<{ status: number; body: unknown }>

const refused = (status: number, code: string, message?: string): Answer => ({
  status,
  body: { code, ...(message ? { message } : {}) },
})

/** A refusal as the machine's Dev Runtime would reply it, so the asking machine reads a DevError. */
function devRefusal(request: PeerDevRequest, code: 'not_found', message: string): Answer {
  return {
    status: 200,
    body: {
      schemaVersion: 1,
      operation: request.operation,
      requestId: randomUUID(),
      ok: false,
      error: { code, retryable: false, message },
    },
  }
}

function terminalAnswer(error: unknown): Answer {
  if (error instanceof PeerTerminalError)
    return refused(error.code === 'busy' ? 429 : error.code === 'not_found' ? 404 : 409, error.code)
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[a-z_]{1,48}$/.test(code)) return refused(409, code)
  return refused(503, 'unavailable')
}

/** One Dev command in this machine's scope, built here: nothing but the body and resource came from the peer. */
export function peerCommand(scope: Scope, request: PeerDevRequest, now = new Date()): DevCommand {
  const operation = request.operation as DevOperation
  const definition = devOperationDefinitions[operation]
  return {
    schemaVersion: 1,
    operation,
    requestId: randomUUID(),
    nonce: randomBytes(16).toString('base64url'),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 30_000).toISOString(),
    scope,
    capabilities: [...definition.capabilities],
    ...(definition.resource && request.resource ? { resource: request.resource } : {}),
    body: request.body,
  }
}

export function createPeerDevRuntimeHost(input: {
  scope: Scope
  /** The authority's in-process lane (`dispatchLocal` with the internal marker). */
  dispatch: (command: DevCommand) => Promise<DevReply>
  /** What this machine calls itself to the peer. */
  label: () => string
  /** The terminal runtime's peer viewer; absent, terminal reads and writes are unavailable. */
  openViewer?: OpenViewer
  /**
   * Which terminals and sessions a paired machine may touch (round-2 N2): only terminals of Dev
   * sessions. Absent, every terminal operation is refused.
   */
  terminals?: Readonly<{
    peerMaySee(terminalId: string): boolean
    isDevSession(runtimeSessionId: string): boolean
  }>
  /**
   * Whether a peer still holds a live grant here (round-2 N8). A peer that lost it has its
   * viewers and their output dropped within `grantCheckMs`, without waiting for it to ask again.
   */
  granted?: (peerId: string) => boolean
  grantCheckMs?: number
  audit?: (line: string) => void
  now?: () => Date
}): PeerDevHost & Readonly<{ detach(peerId?: string): void; checkGrants(): void }> {
  const now = input.now ?? (() => new Date())
  const pump = input.openViewer ? createPeerTerminalPump({ open: input.openViewer }) : undefined
  const terminalsSeam = input.terminals
  let grantTimer: ReturnType<typeof setInterval> | undefined
  const checkGrants = () => {
    if (!pump || !input.granted) return
    for (const peerId of pump.peerIds()) {
      let live = false
      try {
        live = input.granted(peerId)
      } catch {
        live = false
      }
      if (!live) pump.detach(peerId)
    }
    if (pump.size() === 0 && grantTimer) {
      clearInterval(grantTimer)
      grantTimer = undefined
    }
  }
  const watchGrants = () => {
    if (grantTimer || !input.granted) return
    grantTimer = setInterval(checkGrants, input.grantCheckMs ?? 1_000)
    ;(grantTimer as { unref?: () => void }).unref?.()
  }

  const terminal = async (request: PeerDevRequest, caller: PeerDevCaller): Promise<Answer> => {
    if (!pump || !terminalsSeam)
      return refused(503, 'unavailable', 'terminals are not running on this machine')
    const body = request.body
    const terminalId = body.terminalId
    const generation = body.generation
    if (
      typeof terminalId !== 'string' ||
      terminalId.length < 1 ||
      terminalId.length > 64 ||
      typeof generation !== 'number' ||
      !Number.isSafeInteger(generation) ||
      generation < 0
    )
      return refused(400, 'PEER_DEV_INVALID')
    // Only a Dev session's terminal, never a shell of this machine's own person (round-2 N2).
    if (!terminalsSeam.peerMaySee(terminalId)) return refused(404, 'not_found')
    watchGrants()
    try {
      if (request.operation === 'peer.terminal.read') {
        const from = body.fromSequence
        const waitMs = body.waitMs
        if (typeof from !== 'string' || !UINT64.test(from)) return refused(400, 'PEER_DEV_INVALID')
        if (waitMs !== undefined && (typeof waitMs !== 'number' || !Number.isFinite(waitMs)))
          return refused(400, 'PEER_DEV_INVALID')
        const chunk = await pump.read({
          peerId: caller.peerId,
          terminalId,
          generation,
          from: BigInt(from),
          ...(typeof waitMs === 'number' ? { waitMs } : {}),
        })
        return { status: 200, body: chunk }
      }
      const data = body.data
      if (typeof data !== 'string' || !BASE64.test(data)) return refused(400, 'PEER_DEV_INVALID')
      const bytes = Buffer.from(data, 'base64')
      if (bytes.byteLength === 0 || bytes.byteLength > PEER_TERMINAL_MAX_WRITE_BYTES)
        return refused(413, 'PEER_DEV_TOO_LARGE')
      await pump.write({ peerId: caller.peerId, terminalId, generation, bytes })
      return { status: 200, body: { written: bytes.byteLength } }
    } catch (error) {
      return terminalAnswer(error)
    }
  }

  /** Terminal operations on anything but a Dev session's terminal are refused before dispatch. */
  const terminalBounds = (request: PeerDevRequest): Answer | undefined => {
    const operation = request.operation
    if (!operation.startsWith('dev.terminal.')) return undefined
    if (!terminalsSeam)
      return refused(503, 'unavailable', 'terminals are not running on this machine')
    const body = request.body
    if (operation === 'dev.terminal.list') {
      if (
        body.runtimeSessionId !== undefined &&
        (typeof body.runtimeSessionId !== 'string' ||
          !terminalsSeam.isDevSession(body.runtimeSessionId))
      )
        return devRefusal(request, 'not_found', 'no such session')
      return undefined
    }
    if (operation === 'dev.terminal.create') {
      if (
        typeof body.runtimeSessionId !== 'string' ||
        !terminalsSeam.isDevSession(body.runtimeSessionId)
      )
        return devRefusal(request, 'not_found', 'no such session')
      return undefined
    }
    // resize, signal: bound to one terminal, named in the body and the resource.
    const ids = [body.terminalId, request.resource?.id].filter((id) => id !== undefined)
    if (
      ids.length === 0 ||
      !ids.every((id) => typeof id === 'string' && terminalsSeam.peerMaySee(id))
    )
      return devRefusal(request, 'not_found', 'terminal is not registered on this runtime node')
    return undefined
  }

  const host: PeerDevHost = async (request, caller) => {
    if (request.operation === 'peer.hello')
      return {
        status: 200,
        body: { scope: input.scope, label: input.label(), access: caller.access },
      }
    if (request.operation === 'peer.terminal.read' || request.operation === 'peer.terminal.write')
      return terminal(request, caller)
    const outOfBounds = terminalBounds(request)
    if (outOfBounds) return outOfBounds
    let reply = await input.dispatch(peerCommand(input.scope, request, now()))
    // A terminal list shows only the terminals of Dev sessions.
    if (request.operation === 'dev.terminal.list' && reply.ok && terminalsSeam) {
      const page = reply.value as { items?: unknown } | null
      if (page && Array.isArray(page.items))
        reply = {
          ...reply,
          value: {
            ...page,
            items: page.items.filter(
              (item: { id?: unknown }) =>
                typeof item?.id === 'string' && terminalsSeam.peerMaySee(item.id)
            ),
          },
        }
    }
    // A harness update check or update answers with this machine's workspace connections; the
    // asking machine only needs the harness facts, so its git hosting and account bindings stay here.
    if (
      (request.operation === 'dev.harness.updateCheck' ||
        request.operation === 'dev.harness.update') &&
      reply.ok
    ) {
      const connections = reply.value as Record<string, unknown> | null
      if (connections && typeof connections === 'object')
        reply = { ...reply, value: { ...connections, gitHosting: [], harnessAccounts: [] } }
    }
    if (
      devOperationDefinitions[request.operation as DevOperation].capabilities.some((c) =>
        c.endsWith('.manage')
      )
    )
      input.audit?.(
        `"${caller.peerLabel}" ran ${request.operation} here: ${reply.ok ? 'ok' : reply.error.code}`
      )
    return { status: 200, body: reply }
  }
  return Object.assign(host, {
    detach: (peerId?: string) => {
      pump?.detach(peerId)
      if (peerId === undefined && grantTimer) {
        clearInterval(grantTimer)
        grantTimer = undefined
      }
    },
    /** Runs the grant check now; the timer runs it every `grantCheckMs` while viewers exist. */
    checkGrants,
  })
}
