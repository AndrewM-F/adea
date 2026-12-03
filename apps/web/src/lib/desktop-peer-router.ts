// Commands for machines this app controls through a direct pairing (adea#315).
//
// Dev View names a machine's records by the scope they carry. This app's own scope goes to the
// shell as before. A scope that a controlled machine reported as its own (`dev.peer.list`, from the
// machine's signed `peer.hello`) goes to the shell wrapped as `dev.peer.exec`, and the shell seals
// it to that machine; the answer comes back under the operation and request id Dev View sent.
// Any other scope is refused here with `identity_mismatch`, and a machine whose grant was revoked
// with `permission_denied`, before anything is sent.
//
// Terminals on a machine have no stream socket here: the attach and input grants are minted
// locally for the machine's scope, and the "socket" polls `peer.terminal.read` (each read waits up
// to 1.5 s there for output) and sends keystrokes as `peer.terminal.write`.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevStreamTransport, DevStreamTransportSocket } from '@adea-ai/dev-view/platform'
import type {
  DevCommand,
  DevError,
  DevReply,
  DevStreamFrame,
  DevStreamGrant,
  PeerMachine,
  Scope,
} from '@adea-ai/types/dev-runtime'
import {
  PEER_DEV_OPERATIONS,
  PEER_TERMINAL_MAX_READ_BYTES,
  PEER_TERMINAL_MAX_WAIT_MS,
  PEER_TERMINAL_MAX_WRITE_BYTES,
  parsePeerTerminalChunk,
} from '@adea-ai/types/peer-dev'

import { createPeerOutputFilter } from './peer-terminal-filter'

type Execute = (command: DevCommand) => Promise<DevReply>

/** How long a list of machines is trusted before an unknown scope asks for a new one. */
const PEER_LIST_MIN_INTERVAL_MS = 5_000
/** Grants minted for a machine's terminal last as long as the attach would locally. */
const PEER_GRANT_LIFETIME_MS = 5 * 60_000
/** Reads in a row that may fail with a retryable error before the stream gives up. */
const PEER_READ_RETRIES = 3

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

function refusal(command: DevCommand, error: DevError): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { ...error, observedAt: new Date().toISOString() },
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let at = 0; at < bytes.byteLength; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

type Known = { machine: PeerMachine; scope: Scope }

/** A page of a machine's sessions, each with a name to show. */
function named(value: unknown, nameSession: (sessionId: string) => string): unknown {
  const page = value as { items?: unknown } | null
  if (!page || !Array.isArray(page.items)) return value
  return {
    ...page,
    items: page.items.map((item: { id?: unknown; displayName?: unknown }) =>
      typeof item?.id === 'string' &&
      (typeof item.displayName !== 'string' || item.displayName.trim() === '')
        ? { ...item, displayName: nameSession(item.id) }
        : item
    ),
  }
}

export type PeerRouter = Readonly<{
  /** Routes one command by its scope: this app's own, a controlled machine's, or refused. */
  execute: Execute
  /** Wraps a stream transport so the grants minted for a machine's terminal connect here. */
  streams(base: DevStreamTransport | undefined): DevStreamTransport
  /** The machines as last listed. */
  peers(): readonly PeerMachine[]
}>

export function createPeerRouter(input: {
  execute: Execute
  /** This app's own scope, once bound; undefined until then (commands pass straight through). */
  self: () => Scope | undefined
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** The name a session with none of its own shows, the same one its machine shows. */
  nameSession?: (sessionId: string) => string
}): PeerRouter {
  const now = input.now ?? Date.now
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  let listed: readonly PeerMachine[] = []
  let listedAt = Number.NEGATIVE_INFINITY
  let listing: Promise<void> | undefined
  // Every scope a machine ever answered with, so a later revocation is told as one.
  const remembered = new Map<string, string>()
  // One stream channel id per machine: the attach and input grants of one terminal share it.
  const channels = new Map<string, string>()
  const grants = new Map<string, { machineId: string; grant: DevStreamGrant }>()

  const learn = (items: readonly PeerMachine[]) => {
    listed = items
    listedAt = now()
    for (const item of items)
      if (item.scope) remembered.set(item.scope.runtimeNodeId, item.machineId)
  }

  const refresh = async (self: Scope) => {
    if (listing) return listing
    listing = (async () => {
      try {
        const reply = await input.execute(
          buildDevCommand({ operation: 'dev.peer.list', scope: self, body: {} })
        )
        if (reply.ok) learn((reply.value as { items: PeerMachine[] }).items)
      } catch {
        // Unknown scopes stay refused until a list succeeds.
      } finally {
        listing = undefined
      }
    })()
    return listing
  }

  const find = (scope: Scope): Known | undefined => {
    for (const machine of listed)
      if (machine.grant === 'live' && machine.scope && sameScope(machine.scope, scope))
        return { machine, scope: machine.scope }
    return undefined
  }

  const resolve = async (self: Scope, scope: Scope): Promise<Known | { refused: DevError }> => {
    let known = find(scope)
    if (!known && now() - listedAt >= PEER_LIST_MIN_INTERVAL_MS) {
      await refresh(self)
      known = find(scope)
    }
    if (known) return known
    const machineId = remembered.get(scope.runtimeNodeId)
    if (machineId) {
      const machine = listed.find((item) => item.machineId === machineId)
      const name = machine?.nickname ?? machine?.name ?? 'That machine'
      return {
        refused: {
          code: 'permission_denied',
          retryable: false,
          message: `${name} no longer lets this computer control it`,
        },
      }
    }
    return {
      refused: {
        code: 'identity_mismatch',
        retryable: false,
        message: 'the command names a machine this computer does not control',
      },
    }
  }

  /** One operation on a machine, answered under the operation and request id the caller sent. */
  const exec = async (
    self: Scope,
    machineId: string,
    command: Pick<DevCommand, 'operation' | 'requestId' | 'body' | 'resource'>
  ): Promise<DevReply> => {
    const wrapped = buildDevCommand({
      operation: 'dev.peer.exec',
      scope: self,
      body: {
        machineId,
        peerOperation: command.operation,
        body: command.body,
        ...(command.resource ? { binding: command.resource } : {}),
      },
    })
    const reply = await input.execute(wrapped)
    return reply.ok
      ? {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value: reply.value,
          observedAt: reply.observedAt,
        }
      : {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: reply.error,
        }
  }

  const mint = (command: DevCommand, known: Known): DevReply => {
    const body = command.body as {
      terminalId: string
      expectedGeneration: number
      direction: 'read' | 'write'
      fromSequence?: string
    }
    let channelId = channels.get(known.machine.machineId)
    if (!channelId) channels.set(known.machine.machineId, (channelId = crypto.randomUUID()))
    const grant: DevStreamGrant = {
      schemaVersion: 1,
      grantId: crypto.randomUUID(),
      protocol: 'terminal-bytes-v1',
      channelId,
      scope: known.scope,
      resource: { kind: 'terminal', id: body.terminalId, generation: body.expectedGeneration },
      direction: body.direction,
      fromSequence: body.fromSequence ?? '0',
      expiresAt: new Date(now() + PEER_GRANT_LIFETIME_MS).toISOString(),
      maxFrameBytes:
        body.direction === 'read' ? PEER_TERMINAL_MAX_READ_BYTES : PEER_TERMINAL_MAX_WRITE_BYTES,
    }
    // Bounded: a pane mints two per attach; old ones are dropped once they expire.
    for (const [id, entry] of grants)
      if (Date.parse(entry.grant.expiresAt) < now()) grants.delete(id)
    grants.set(grant.grantId, { machineId: known.machine.machineId, grant })
    return {
      schemaVersion: 1,
      operation: command.operation,
      requestId: command.requestId,
      ok: true,
      value: grant,
      observedAt: new Date(now()).toISOString(),
    }
  }

  const execute: Execute = async (command) => {
    const self = input.self()
    if (!self || sameScope(self, command.scope)) {
      const reply = await input.execute(command)
      if (reply.ok && command.operation === 'dev.peer.list')
        learn((reply.value as { items: PeerMachine[] }).items)
      if (reply.ok && command.operation === 'dev.peer.sessions' && input.nameSession)
        return { ...reply, value: named(reply.value, input.nameSession) }
      return reply
    }
    const known = await resolve(self, command.scope)
    if ('refused' in known) return refusal(command, known.refused)
    if (command.operation === 'dev.terminal.attach' || command.operation === 'dev.terminal.input') {
      // The machine checks the terminal and its generation on the first read or write, and
      // refuses keystrokes from a machine it lets only look.
      return mint(command, known)
    }
    if (!Object.hasOwn(PEER_DEV_OPERATIONS, command.operation))
      return refusal(command, {
        code: 'unsupported_capability',
        retryable: false,
        message: 'that is not available on another machine yet',
      })
    return exec(self, known.machine.machineId, command)
  }

  const peerSocket = (
    self: Scope,
    machineId: string,
    grant: DevStreamGrant,
    handlers: Parameters<DevStreamTransport['connect']>[1]
  ): DevStreamTransportSocket => {
    let open = true
    let pending = 0
    let writes: Promise<void> = Promise.resolve()
    const terminalId = grant.resource.id
    const generation = grant.resource.generation
    const close = (code: number, reason: string) => {
      if (!open) return
      open = false
      handlers.onClose(code, reason)
    }
    const fail = (error: DevError) => {
      if (!open) return
      handlers.onFrame({ type: 'error', error })
      close(1011, error.message)
    }
    const call = (operation: 'peer.terminal.read' | 'peer.terminal.write', body: object) =>
      exec(self, machineId, {
        operation: operation as DevCommand['operation'],
        requestId: crypto.randomUUID(),
        body: { terminalId, generation, ...body },
      })

    queueMicrotask(() => {
      if (!open) return
      handlers.onFrame({
        type: 'opened',
        protocol: grant.protocol,
        generation,
        nextSequence: grant.fromSequence,
      })
      if (grant.direction !== 'read') return
      void (async () => {
        let cursor = grant.fromSequence
        // Frames count what reached the pane; the filter may hold a cut sequence back for a read.
        let emitted = BigInt(grant.fromSequence)
        const filter = createPeerOutputFilter()
        const show = (bytes: Uint8Array) => {
          if (bytes.byteLength === 0) return
          handlers.onFrame({ type: 'data', sequence: emitted.toString(), bytes } as DevStreamFrame)
          emitted += BigInt(bytes.byteLength)
        }
        let failures = 0
        // `open` changes when the socket closes, between reads.
        for (;;) {
          if (!open) return
          const reply = await call('peer.terminal.read', {
            fromSequence: cursor,
            waitMs: PEER_TERMINAL_MAX_WAIT_MS,
          }).catch((): DevReply => ({
            schemaVersion: 1,
            operation: 'dev.peer.exec',
            requestId: crypto.randomUUID(),
            ok: false,
            error: { code: 'remote_unavailable', retryable: true, message: 'unreachable' },
          }))
          if (!open) return
          if (!reply.ok) {
            failures += 1
            if (!reply.error.retryable || failures > PEER_READ_RETRIES) return fail(reply.error)
            await sleep(500 * failures)
            continue
          }
          failures = 0
          const chunk = parsePeerTerminalChunk(reply.value)
          if (!chunk || chunk.sequence !== cursor)
            return fail({
              code: 'sequence_gap',
              retryable: true,
              message: 'terminal output skipped',
            })
          const bytes = fromBase64(chunk.data)
          // Escape sequences that would act on this machine (its clipboard, links, the app) are
          // blanked before the pane sees them (round-2 N6).
          show(filter.push(bytes))
          cursor = chunk.nextSequence
          if (chunk.closed && bytes.byteLength === 0) {
            show(filter.flush())
            handlers.onFrame({ type: 'close', code: 'normal', reason: chunk.closed })
            return close(1000, chunk.closed)
          }
        }
      })()
    })

    return {
      get open() {
        return open
      },
      get bufferedAmount() {
        return pending
      },
      send(frame: DevStreamFrame) {
        if (!open) throw new Error('terminal stream is closed')
        // Acks steer a local relay's credit; the machine's reads are paced by the long wait.
        if (frame.type !== 'input' || grant.direction !== 'write') return
        const bytes = frame.bytes.slice()
        pending += bytes.byteLength
        writes = writes.then(async () => {
          try {
            if (!open) return
            const reply = await call('peer.terminal.write', { data: toBase64(bytes) })
            if (!reply.ok) fail(reply.error)
          } catch {
            fail({
              code: 'remote_unavailable',
              retryable: true,
              message: 'keystrokes were not sent',
            })
          } finally {
            pending -= bytes.byteLength
          }
        })
      },
      close(code: number, reason: string) {
        close(code, reason)
      },
    }
  }

  return {
    execute,
    peers: () => listed,
    streams: (base) => ({
      connect(grant, handlers) {
        const entry = grants.get(grant.grantId)
        if (!entry) {
          if (!base) throw new Error('streams are unavailable')
          return base.connect(grant, handlers)
        }
        grants.delete(grant.grantId)
        const self = input.self()
        if (!self) throw new Error('streams are unavailable')
        return peerSocket(self, entry.machineId, entry.grant, handlers)
      },
    }),
  }
}
