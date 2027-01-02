// Commands for machines this app controls through a direct pairing or the person's Adea account
// (adea#315).
//
// Dev View names a machine's records by the scope they carry. This app's own scope goes to the
// shell as before. A scope that a controlled machine reported as its own (`dev.peer.list`, from the
// machine's signed `peer.hello`) goes to the shell wrapped as `dev.peer.exec`, and the shell seals
// it to that machine; the answer comes back under the operation and request id Dev View sent.
// Any other scope is refused here with `identity_mismatch`, and a machine whose grant was revoked
// with `permission_denied`, before anything is sent.
//
// The person's machines on their Adea account (`account` input, workspace-ui account-peer-link.ts)
// are listed here, after the shell's: each is asked `peer.hello` through the relay, sealed by this
// window's approved session, and its Dev requests go the same way instead of through the shell. A
// machine that answers with this app's own scope (this computer) or with the scope of a machine
// already paired directly is left out, so one machine is never listed twice.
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
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import { devOperationDecoders } from '@adea-ai/types/dev-runtime'
import { decodeDevStreamRelayBase64 } from '@adea-ai/types/dev-runtime-video'
import type { AccountPeerLink } from '@adea-ai/workspace-ui/account-peer-link'
import { peerRefusalError, unwrapPeerAnswer } from '@adea-ai/types/peer-dev-answer'
import {
  parsePeerHello,
  type PeerDevRequest,
  type PeerHello,
  PEER_DEV_OPERATIONS,
  PEER_IDEMPOTENCY_KEY,
  PEER_FILE_MAX_READ_BYTES,
  PEER_FILE_MAX_WRITE_BYTES,
  PEER_TERMINAL_MAX_READ_BYTES,
  PEER_TERMINAL_MAX_WAIT_MS,
  PEER_TERMINAL_MAX_WRITE_BYTES,
  parsePeerTerminalChunk,
} from '@adea-ai/types/peer-dev'

import { isTypedText, joinTypedText } from './desktop-stream-transport'
import { createPeerOutputFilter } from './peer-terminal-filter'

type Execute = (command: DevCommand) => Promise<DevReply>

/** How long a list of machines is trusted before an unknown scope asks for a new one. */
const PEER_LIST_MIN_INTERVAL_MS = 5_000
/** Grants minted for a machine's terminal last as long as the attach would locally. */
const PEER_GRANT_LIFETIME_MS = 5 * 60_000
/** Reads in a row that may fail with a retryable error before the stream gives up. */
const PEER_READ_RETRIES = 3
/** How long an account machine's `peer.hello` answer stands before the list asks again. */
const ACCOUNT_HELLO_TTL_MS = 30_000
/** The prefix of an account machine's id (workspace-ui account-peer-link.ts). */
const ACCOUNT_PEER_PREFIX = 'account:'

const isAccountPeer = (machineId: unknown): machineId is string =>
  typeof machineId === 'string' && machineId.startsWith(ACCOUNT_PEER_PREFIX)

type AccountSeen = { at: number; grant: PeerMachine['grant']; hello?: PeerHello }

function refusal(command: DevCommand, error: DevError): DevReply {
  return {
    schemaVersion: 1,
    operation: command.operation,
    requestId: command.requestId,
    ok: false,
    error: { ...error, observedAt: new Date().toISOString() },
  }
}

/** A thrown DevError as it is, anything else as the machine being unreachable. */
function asDevError(error: unknown, name: string): DevError {
  const value = error as Partial<DevError> | null
  if (value && typeof value.code === 'string' && typeof value.message === 'string')
    return { code: value.code, retryable: value.retryable === true, message: value.message }
  return peerRefusalError(
    { kind: 'refused', reason: 'unreachable', code: 'RELAY_UNAVAILABLE' },
    name
  )
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let at = 0; at < bytes.byteLength; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(binary)
}

function terminalOutput(value: unknown, cursor: string) {
  const chunk = parsePeerTerminalChunk(value)
  if (!chunk || chunk.sequence !== cursor) return undefined
  try {
    const bytes = chunk.data
      ? decodeDevStreamRelayBase64(chunk.data, PEER_TERMINAL_MAX_READ_BYTES)
      : new Uint8Array()
    if (BigInt(chunk.nextSequence) - BigInt(cursor) !== BigInt(bytes.byteLength)) return undefined
    return { chunk, bytes }
  } catch {
    return undefined
  }
}

type Known = { machine: PeerMachine; scope: Scope }

/** A page of a machine's sessions, each with a name to show. */
function named(value: unknown, nameSession: (sessionId: string) => string): unknown {
  const page = value as { items?: unknown } | null
  if (!page || !Array.isArray(page.items)) return value
  const source = page.items
  let items: unknown[] | undefined
  for (let index = 0; index < source.length; index++) {
    if (!(index in source)) continue
    const item = source[index] as { id?: unknown; displayName?: unknown }
    if (
      typeof item?.id === 'string' &&
      (typeof item.displayName !== 'string' || item.displayName.trim() === '')
    ) {
      const id = item.id
      if (!items) items = source.slice()
      items[index] = { ...item, displayName: nameSession(id) }
    }
  }
  return items ? { ...page, items } : value
}

type AccountMachineSnapshot = {
  machineId: string
  name: string
  online: boolean
  install: PeerMachine['install']
  seen: AccountSeen | undefined
}

type AccountProjection = {
  link: AccountPeerLink
  selfNodeId: string
  directNodes: readonly string[]
  machines: readonly AccountMachineSnapshot[]
  result: PeerMachine[]
}

type RouteSnapshot = {
  machine: PeerMachine
  machineId: string
  grant: PeerMachine['grant']
  nickname: string | undefined
  name: string
  scopeRef: Scope | undefined
  scope: { accountId: string; workspaceId: string; runtimeNodeId: string } | undefined
}

type GrantEntry = { machineId: string; grant: DevStreamGrant; expiresAtMs: number }
type ExpiryEntry = { at: number; grantId: string }

function expiryPush(heap: ExpiryEntry[], entry: ExpiryEntry) {
  let index = heap.length
  heap.push(entry)
  while (index > 0) {
    const parent = (index - 1) >> 1
    if (heap[parent]!.at <= entry.at) break
    heap[index] = heap[parent]!
    index = parent
  }
  heap[index] = entry
}

function expiryPop(heap: ExpiryEntry[]): ExpiryEntry | undefined {
  if (heap.length === 0) return undefined
  const top = heap[0]!
  const last = heap.pop()!
  if (heap.length > 0) {
    let index = 0
    for (;;) {
      const left = index * 2 + 1
      if (left >= heap.length) break
      const right = left + 1
      const child = right < heap.length && heap[right]!.at < heap[left]!.at ? right : left
      if (heap[child]!.at >= last.at) break
      heap[index] = heap[child]!
      index = child
    }
    heap[index] = last
  }
  return top
}

function expiryCompact(heap: ExpiryEntry[], grants: Map<string, GrantEntry>) {
  const live: ExpiryEntry[] = []
  for (const entry of heap) {
    const grant = grants.get(entry.grantId)
    if (grant && grant.expiresAtMs === entry.at) live.push(entry)
  }
  for (let index = (live.length >> 1) - 1; index >= 0; index--) {
    let parent = index
    const entry = live[parent]!
    for (;;) {
      const left = parent * 2 + 1
      if (left >= live.length) break
      const right = left + 1
      const child = right < live.length && live[right]!.at < live[left]!.at ? right : left
      if (live[child]!.at >= entry.at) break
      live[parent] = live[child]!
      parent = child
    }
    live[parent] = entry
  }
  heap.length = 0
  for (const entry of live) heap.push(entry)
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
  /** The relay route to the person's account machines, while the window has one. */
  account?: () => AccountPeerLink | undefined
  /** Says that keys sent just before their pane closed may not have been typed. */
  onTypingLost?: (message: string) => void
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
  const grants = new Map<string, GrantEntry>()
  const expiryHeap: ExpiryEntry[] = []

  // What each account machine said last, by machine id; and their names for refusals.
  const accountSeen = new Map<string, AccountSeen>()
  const accountNames = new Map<string, string>()

  // The route tables built on first use for `listed`, reused while an unchanged list is refreshed.
  let routeByNode: Map<string, Known[]> | undefined
  let routeById: Map<string, PeerMachine> | undefined
  let routeSnapshot: RouteSnapshot[] | undefined
  let accountProjection: AccountProjection | undefined

  const listMatchesRoutes = (items: readonly PeerMachine[]) => {
    const snapshot = routeSnapshot
    if (!snapshot || snapshot.length !== items.length) return false
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!
      const previous = snapshot[index]!
      const scope = item.scope
      const prior = previous.scope
      if (item === previous.machine && scope === previous.scopeRef) {
        // Same immutable objects: only a mutated grant or scope would change routing.
        if (item.machineId !== previous.machineId || item.grant !== previous.grant) return false
        if (!scope) continue
        if (
          !prior ||
          scope.accountId !== prior.accountId ||
          scope.workspaceId !== prior.workspaceId ||
          scope.runtimeNodeId !== prior.runtimeNodeId
        )
          return false
        continue
      }
      if (
        item.machineId !== previous.machineId ||
        item.grant !== previous.grant ||
        item.nickname !== previous.nickname ||
        item.name !== previous.name
      )
        return false
      if (!scope) {
        if (prior) return false
        continue
      }
      if (
        !prior ||
        scope.accountId !== prior.accountId ||
        scope.workspaceId !== prior.workspaceId ||
        scope.runtimeNodeId !== prior.runtimeNodeId
      )
        return false
    }
    return true
  }

  const buildRoutes = (items: readonly PeerMachine[]) => {
    const byNode = new Map<string, Known[]>()
    const byId = new Map<string, PeerMachine>()
    const snapshot: RouteSnapshot[] = []
    for (let index = 0; index < items.length; index++) {
      const item = items[index]!
      const scope = item.scope
      const copiedScope = scope
        ? {
            accountId: scope.accountId,
            workspaceId: scope.workspaceId,
            runtimeNodeId: scope.runtimeNodeId,
          }
        : undefined
      snapshot.push({
        machine: item,
        machineId: item.machineId,
        grant: item.grant,
        nickname: item.nickname,
        name: item.name,
        scopeRef: scope,
        scope: copiedScope,
      })
      if (!byId.has(item.machineId)) byId.set(item.machineId, item)
      if (!scope) continue
      const node = scope.runtimeNodeId
      if (remembered.get(node) !== item.machineId) remembered.set(node, item.machineId)
      if (item.grant !== 'live') continue
      let bucket = byNode.get(node)
      if (!bucket) byNode.set(node, (bucket = []))
      bucket.push({ machine: item, scope })
    }
    routeByNode = byNode
    routeById = byId
    routeSnapshot = snapshot
  }

  const accountName = (machineId: string) => accountNames.get(machineId) ?? 'That machine'

  /** One Dev request to an account machine: its value, or the DevError it carries. */
  const accountCall = async (machineId: string, request: PeerDevRequest): Promise<unknown> => {
    const link = input.account?.()
    const name = accountName(machineId)
    if (!link)
      throw {
        code: 'remote_unavailable',
        retryable: true,
        message: `${name} cannot be reached`,
      } satisfies DevError
    const answer = await link.send(machineId, request)
    if (answer.kind === 'refused' && answer.reason === 'revoked')
      accountSeen.set(machineId, { at: now(), grant: 'revoked' })
    return unwrapPeerAnswer(answer, request.operation, name)
  }

  const accountHello = async (link: AccountPeerLink, machineId: string): Promise<AccountSeen> => {
    const last = accountSeen.get(machineId)
    const answer = await link
      .send(machineId, { v: 1, operation: 'peer.hello', body: {} })
      .catch(() => undefined)
    if (!answer || answer.kind === 'refused') {
      if (answer?.reason === 'revoked') return { at: now(), grant: 'revoked' }
      if (answer?.reason === 'pending') return { at: now(), grant: 'pending' }
      // Unreachable or busy now: keep what it said last time, but ask again on the next list.
      return {
        at: 0,
        grant: last?.grant ?? 'unknown',
        ...(last?.hello ? { hello: last.hello } : {}),
      }
    }
    const hello = answer.status === 200 ? parsePeerHello(answer.body) : undefined
    return hello ? { at: now(), grant: 'live', hello } : { at: now(), grant: 'unknown' }
  }

  /** The account machines, after the machines the shell listed (which win a shared scope). */
  const accountMachines = async (
    self: Scope,
    direct: readonly PeerMachine[],
    refresh: boolean
  ): Promise<PeerMachine[]> => {
    const link = input.account?.()
    if (!link) return []
    const machines = await link.machines().catch(() => [])
    let pending: Promise<void>[] | undefined
    for (const machine of machines) {
      accountNames.set(machine.machineId, machine.name)
      if (machine.state !== 'online') continue
      const last = accountSeen.get(machine.machineId)
      if (!refresh && last && now() - last.at < ACCOUNT_HELLO_TTL_MS) continue
      const update = accountHello(link, machine.machineId).then((seen) => {
        accountSeen.set(machine.machineId, seen)
      })
      if (pending) pending.push(update)
      else pending = [update]
    }
    if (pending) await Promise.all(pending)

    const cached = accountProjection
    let same =
      cached !== undefined && cached.link === link && cached.selfNodeId === self.runtimeNodeId
    if (same && cached) {
      const previous = cached.machines
      if (previous.length !== machines.length) same = false
      else {
        for (let index = 0; index < machines.length; index++) {
          const machine = machines[index]!
          const snapshot = previous[index]!
          if (
            snapshot.machineId !== machine.machineId ||
            snapshot.name !== machine.name ||
            snapshot.online !== (machine.state === 'online') ||
            snapshot.install !== machine.install ||
            snapshot.seen !== accountSeen.get(machine.machineId)
          ) {
            same = false
            break
          }
        }
      }
      if (same) {
        const directNodes = cached.directNodes
        let index = 0
        for (const machine of direct) {
          if (!machine.scope) continue
          if (directNodes[index] !== machine.scope.runtimeNodeId) {
            same = false
            break
          }
          index += 1
        }
        if (same && index !== directNodes.length) same = false
      }
      if (same) return cached.result
    }

    const directNodes: string[] = []
    const taken = new Set<string>()
    for (const machine of direct) {
      if (!machine.scope) continue
      const node = machine.scope.runtimeNodeId
      taken.add(node)
      directNodes.push(node)
    }
    const nodes = new Map<string, number>()
    for (const machine of machines) {
      const node = accountSeen.get(machine.machineId)?.hello?.scope.runtimeNodeId
      if (node) nodes.set(node, (nodes.get(node) ?? 0) + 1)
    }
    const result: PeerMachine[] = []
    const snapshots: AccountMachineSnapshot[] = []
    for (const machine of machines) {
      const machineId = machine.machineId
      const machineName = machine.name
      const online = machine.state === 'online'
      const install = machine.install
      const seen = accountSeen.get(machineId)
      snapshots.push({
        machineId,
        name: machineName,
        online,
        install,
        seen,
      })
      const scope = seen?.hello?.scope
      // This computer itself, or a machine already listed through its direct pairing.
      if (scope && (scope.runtimeNodeId === self.runtimeNodeId || taken.has(scope.runtimeNodeId)))
        continue
      // Two machines claiming one scope are never routed to.
      const scopeOk = scope !== undefined && nodes.get(scope.runtimeNodeId) === 1
      const grant: PeerMachine['grant'] =
        seen?.grant === 'live' && !scopeOk ? 'unknown' : (seen?.grant ?? 'unknown')
      result.push({
        machineId,
        name: machineName.slice(0, 64) || 'Machine',
        via: 'account',
        state: online ? 'reachable' : 'unreachable',
        grant,
        ...(grant === 'live' && seen?.hello
          ? {
              access: seen.hello.access,
              scope: seen.hello.scope,
              label: seen.hello.label,
              ...(seen.hello.worktreeSessions ? { worktreeSessions: true as const } : {}),
              ...(seen.hello.sandboxSessions ? { sandboxSessions: true as const } : {}),
              ...(seen.hello.usageLimits ? { usageLimits: true as const } : {}),
            }
          : {}),
        ...(seen && seen.at > 0 ? { checkedAt: new Date(seen.at).toISOString() } : {}),
        ...(install ? { install } : {}),
      })
    }
    accountProjection = {
      link,
      selfNodeId: self.runtimeNodeId,
      directNodes,
      machines: snapshots,
      result,
    }
    return result
  }

  /** The shell's list of machines with the account machines added. */
  const withAccount = async (self: Scope, reply: DevReply, refresh: boolean): Promise<DevReply> => {
    if (!reply.ok || !input.account?.()) return reply
    const page = reply.value as { items: PeerMachine[] }
    const account = await accountMachines(self, page.items, refresh)
    return account.length === 0
      ? reply
      : { ...reply, value: { ...page, items: [...page.items, ...account] } }
  }

  /** dev.peer.projects, sessions, worktrees and exec for an account machine, answered here. */
  const accountPeerOperation = async (command: DevCommand): Promise<DevReply> => {
    const body = command.body as Record<string, unknown>
    const machineId = body.machineId as string
    const page = {
      ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
      ...(body.limit !== undefined ? { limit: body.limit } : {}),
    }
    const byProject = body.projectId !== undefined ? { projectId: body.projectId } : {}
    let request: PeerDevRequest | undefined
    if (command.operation === 'dev.peer.projects')
      request = { v: 1, operation: 'dev.project.list', body: page }
    else if (command.operation === 'dev.peer.sessions')
      request = { v: 1, operation: 'dev.session.list', body: { ...byProject, ...page } }
    else if (command.operation === 'dev.peer.worktrees')
      request = { v: 1, operation: 'dev.worktree.list', body: { ...byProject, ...page } }
    else {
      const operation = body.peerOperation
      // Folder sync steps are the desktop's own (adea#317): a window never sends them itself.
      if (
        !Object.hasOwn(PEER_DEV_OPERATIONS, operation as string) ||
        operation === 'peer.hello' ||
        String(operation).startsWith('peer.sync.')
      )
        return refusal(command, {
          code: 'unsupported_capability',
          retryable: false,
          message: 'that operation cannot run on another machine',
        })
      request = {
        v: 1,
        operation: operation as PeerDevRequest['operation'],
        body: (body.body ?? {}) as Record<string, unknown>,
        ...(body.binding ? { resource: body.binding as PeerDevRequest['resource'] } : {}),
      }
    }
    try {
      const value = await accountCall(machineId, request)
      return {
        schemaVersion: 1,
        operation: command.operation,
        requestId: command.requestId,
        ok: true,
        value:
          command.operation === 'dev.peer.sessions' && input.nameSession
            ? named(value, input.nameSession)
            : value,
        observedAt: new Date(now()).toISOString(),
      }
    } catch (error) {
      return refusal(command, asDevError(error, accountName(machineId)))
    }
  }

  const learn = (items: readonly PeerMachine[]) => {
    const unchanged = listMatchesRoutes(items)
    listed = items
    listedAt = now()
    if (unchanged) return
    routeByNode = undefined
    routeById = undefined
    routeSnapshot = undefined
    for (const item of items) {
      const scope = item.scope
      if (!scope) continue
      const node = scope.runtimeNodeId
      if (remembered.get(node) !== item.machineId) remembered.set(node, item.machineId)
    }
  }

  const refresh = async (self: Scope) => {
    if (listing) return listing
    listing = (async () => {
      try {
        const reply = await withAccount(
          self,
          await input.execute(
            buildDevCommand({ operation: 'dev.peer.list', scope: self, body: {} })
          ),
          false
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
    if (!routeByNode || !routeById) buildRoutes(listed)
    const bucket = routeByNode!.get(scope.runtimeNodeId)
    if (!bucket) return undefined
    for (const known of bucket) if (sameScope(known.scope, scope)) return known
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
      const machine = routeById?.get(machineId)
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
    command: Pick<DevCommand, 'operation' | 'requestId' | 'body' | 'resource' | 'idempotencyKey'>
  ): Promise<DevReply> => {
    // A change the window may send again (a queued follow-up) keeps its key on the way; the
    // machine scopes it to this sender. A key the peer protocol cannot carry is left out.
    const key =
      command.idempotencyKey !== undefined && PEER_IDEMPOTENCY_KEY.test(command.idempotencyKey)
        ? command.idempotencyKey
        : undefined
    if (isAccountPeer(machineId)) {
      try {
        const value = await accountCall(machineId, {
          v: 1,
          operation: command.operation as PeerDevRequest['operation'],
          body: (command.body ?? {}) as Record<string, unknown>,
          ...(command.resource ? { resource: command.resource as PeerDevRequest['resource'] } : {}),
          ...(key ? { idempotencyKey: key } : {}),
        })
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: true,
          value,
          observedAt: new Date(now()).toISOString(),
        }
      } catch (error) {
        return {
          schemaVersion: 1,
          operation: command.operation,
          requestId: command.requestId,
          ok: false,
          error: {
            ...asDevError(error, accountName(machineId)),
            observedAt: new Date(now()).toISOString(),
          },
        }
      }
    }
    const wrapped = buildDevCommand({
      operation: 'dev.peer.exec',
      scope: self,
      body: {
        machineId,
        peerOperation: command.operation,
        body: command.body,
        ...(command.resource ? { binding: command.resource } : {}),
      },
      ...(key ? { idempotencyKey: key } : {}),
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
    const expiresAt = new Date(now() + PEER_GRANT_LIFETIME_MS).toISOString()
    const expiresAtMs = Date.parse(expiresAt)
    // Bounded: a pane mints two per attach; old ones are dropped once they expire.
    if (expiryHeap.length > 0) {
      const pruneAt = now()
      while (expiryHeap.length > 0 && expiryHeap[0]!.at < pruneAt) {
        const expired = expiryPop(expiryHeap)!
        const entry = grants.get(expired.grantId)
        if (entry && entry.expiresAtMs === expired.at) grants.delete(expired.grantId)
      }
      if (expiryHeap.length > 64 && expiryHeap.length > grants.size * 4 + 64)
        expiryCompact(expiryHeap, grants)
    }
    const grant: DevStreamGrant = {
      schemaVersion: 1,
      grantId: crypto.randomUUID(),
      protocol: 'terminal-bytes-v1',
      channelId,
      scope: known.scope,
      resource: { kind: 'terminal', id: body.terminalId, generation: body.expectedGeneration },
      direction: body.direction,
      fromSequence: body.fromSequence ?? '0',
      expiresAt,
      maxFrameBytes:
        body.direction === 'read' ? PEER_TERMINAL_MAX_READ_BYTES : PEER_TERMINAL_MAX_WRITE_BYTES,
    }
    grants.set(grant.grantId, {
      machineId: known.machine.machineId,
      grant,
      expiresAtMs,
    })
    expiryPush(expiryHeap, { at: expiresAtMs, grantId: grant.grantId })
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
      // A request about an account machine is answered here, over the relay.
      if (
        self &&
        (command.operation === 'dev.peer.projects' ||
          command.operation === 'dev.peer.sessions' ||
          command.operation === 'dev.peer.worktrees' ||
          command.operation === 'dev.peer.exec') &&
        isAccountPeer((command.body as { machineId?: unknown } | null)?.machineId)
      )
        return accountPeerOperation(command)
      let reply = await input.execute(command)
      if (self && command.operation === 'dev.peer.list')
        reply = await withAccount(
          self,
          reply,
          (command.body as { refresh?: unknown } | null)?.refresh === true
        )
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
    if (command.operation === 'dev.files.write') {
      const body = command.body as Record<string, unknown>
      const content = body.content
      if (!(content instanceof Uint8Array))
        return refusal(command, {
          code: 'invalid_state',
          retryable: false,
          message: 'Expected file content as bytes.',
        })
      if (content.byteLength > PEER_FILE_MAX_WRITE_BYTES)
        return refusal(command, {
          code: 'limit_exceeded',
          retryable: false,
          message: 'Save at most 32 KiB to a paired host.',
        })
      return exec(self, known.machine.machineId, {
        ...command,
        body: { ...body, content: toBase64(content) },
      })
    }
    const reply = await exec(self, known.machine.machineId, command)
    if (!reply.ok || command.operation !== 'dev.files.read') return reply
    try {
      const value = reply.value as { bytes?: unknown }
      const bytes =
        value.bytes === ''
          ? new Uint8Array()
          : decodeDevStreamRelayBase64(value.bytes, PEER_FILE_MAX_READ_BYTES)
      return devOperationDecoders['dev.files.read'].reply({ ...reply, value: { ...value, bytes } })
    } catch {
      return refusal(command, {
        code: 'invalid_state',
        retryable: false,
        message: 'The machine returned an invalid file window.',
      })
    }
  }

  /** The writes still on their way to each terminal, so a pane opened again types after them. */
  const typing = new Map<string, Promise<void>>()

  const peerSocket = (
    self: Scope,
    machineId: string,
    grant: DevStreamGrant,
    handlers: Parameters<DevStreamTransport['connect']>[1]
  ): DevStreamTransportSocket => {
    let open = true
    let pending = 0
    let writing = false
    let queued: Array<Extract<DevStreamFrame, { type: 'input' }> | undefined> = []
    let queuedHead = 0
    const terminalId = grant.resource.id
    const generation = grant.resource.generation
    const typingKey = `${machineId}:${terminalId}:${generation}`
    let before: Promise<void> | undefined
    let failed = false
    const close = (code: number, reason: string) => {
      if (!open) return
      open = false
      handlers.onClose(code, reason)
    }
    const fail = (error: DevError) => {
      // After one unconfirmed write, what is queued would land out of place.
      failed = true
      if (!open) {
        // No pane is left to say it.
        if (grant.direction === 'write') input.onTypingLost?.(error.message)
        return
      }
      handlers.onFrame({ type: 'error', error })
      close(1011, error.message)
    }
    const call = (operation: 'peer.terminal.read' | 'peer.terminal.write', body: object) =>
      exec(self, machineId, {
        operation: operation as DevCommand['operation'],
        requestId: crypto.randomUUID(),
        body: { terminalId, generation, ...body },
      })

    // One write at a time, in order. What is typed while one is on its way goes out together as the
    // next, as the local transport does, so fast typing never falls behind one trip per key.
    // Closing the pane takes nothing back: what was typed before still goes.
    const writeQueued = async () => {
      if (before) await before
      while (queuedHead < queued.length) {
        const first = queued[queuedHead]!
        queued[queuedHead++] = undefined
        let size = first.bytes.byteLength
        let batch: Extract<DevStreamFrame, { type: 'input' }>[] | undefined
        if (isTypedText(first)) {
          while (queuedHead < queued.length) {
            const next = queued[queuedHead]!
            if (size + next.bytes.byteLength > grant.maxFrameBytes || !isTypedText(next)) break
            queued[queuedHead++] = undefined
            if (!batch) batch = [first]
            batch.push(next)
            size += next.bytes.byteLength
          }
        }
        if (!failed) {
          const bytes = batch ? joinTypedText(batch.map((frame) => ({ frame }))).bytes : first.bytes
          await write(bytes)
        }
        pending -= size
        if (queuedHead > 256 && queuedHead * 2 >= queued.length) {
          queued = queued.slice(queuedHead)
          queuedHead = 0
        }
      }
      queued = []
      queuedHead = 0
      writing = false
    }
    const write = async (bytes: Uint8Array) => {
      try {
        const reply = await call('peer.terminal.write', { data: toBase64(bytes) })
        if (!reply.ok) {
          fail(reply.error)
          return
        }
        const receipt = reply.value as { written?: unknown } | null
        if (receipt?.written !== bytes.byteLength)
          fail({
            code: 'remote_unavailable',
            retryable: false,
            message: 'The machine did not confirm all terminal input.',
          })
      } catch {
        fail({
          code: 'remote_unavailable',
          retryable: false,
          message: 'ADEA could not confirm whether the keystrokes reached the terminal.',
        })
      }
    }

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
        const recover = async (error: DevError) => {
          failures += 1
          if (!error.retryable || failures > PEER_READ_RETRIES) {
            fail(error)
            return false
          }
          await sleep(500 * failures)
          return open
        }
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
            if (!(await recover(reply.error))) return
            continue
          }
          const output = terminalOutput(reply.value, cursor)
          if (!output)
            return fail({
              code: 'sequence_gap',
              retryable: true,
              message: 'terminal output skipped',
            })
          const { chunk, bytes } = output
          // Escape sequences that would act on this machine (its clipboard, links, the app) are
          // blanked before the pane sees them (round-2 N6).
          show(filter.push(bytes))
          cursor = chunk.nextSequence
          if (bytes.byteLength === 0 && chunk.closed === 'lost') {
            // A new Core viewer repaints at this cursor. Its output cannot complete an
            // unfinished escape sequence from the viewer that was lost.
            show(filter.flush())
            if (
              !(await recover({
                code: 'remote_unavailable',
                retryable: true,
                message: 'Terminal output stopped arriving from the machine.',
              }))
            )
              return
            continue
          }
          failures = 0
          if (bytes.byteLength === 0 && chunk.closed === 'exited') {
            show(filter.flush())
            handlers.onFrame({ type: 'close', code: 'normal', reason: 'exited' })
            return close(1000, 'exited')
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
        queued.push({ ...frame, bytes: frame.bytes.slice() })
        pending += frame.bytes.byteLength
        if (writing) return
        writing = true
        before = typing.get(typingKey)
        const written = writeQueued().finally(() => {
          if (typing.get(typingKey) === written) typing.delete(typingKey)
        })
        typing.set(typingKey, written)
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
        // Expiry is also checked here: there may not have been another mint to prune the map.
        if (!entry || entry.expiresAtMs < now()) {
          if (entry) grants.delete(grant.grantId)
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
