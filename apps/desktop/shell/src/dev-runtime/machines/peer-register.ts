// dev.peer.*: Dev work on a machine this app controls through a direct pairing (adea#315).
//
// The machine runs the work in its own scope (dev-runtime/peer/peer-host.ts there); this app only
// sends sealed requests through the pairing's session (pi-device/direct-machines.ts `peerDev`) and
// reads the answers. Every request names the machine by its id here, never by an address or a
// scope the window made up. The window learns each machine's Dev scope from `dev.peer.list`, which
// asks the machine itself (`peer.hello`, signed by the key this app pinned when pairing).
//
// Refusals keep their meaning across the hop: a revoked or missing grant is `permission_denied`
// and is not retried, a machine that cannot be reached or whose app is closed is
// `remote_unavailable`, and an error the machine's own runtime raised is passed through as it is.
import type {
  DevCommand,
  DevError,
  DevOperation,
  PeerMachine,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import { unwrapPeerAnswer } from '../../../../../../packages/types/src/peer-dev-answer'
import {
  isPeerDevOperation,
  PEER_IDEMPOTENCY_KEY,
  parsePeerHello,
  parsePeerResource,
  type PeerDevRequest,
  type PeerHello,
} from '../../../../../../packages/types/src/peer-dev'
import type { DirectMachines } from '../../pi-device/direct-machines'
import type { MachineMeta } from '../../herdr-core/machine-meta'
import type { ChannelAuthority } from '../channel/authority'

/** How long one machine's `peer.hello` answer stands before the list asks again. */
const HELLO_TTL_MS = 30_000

type Seen = {
  at: number
  grant: PeerMachine['grant']
  hello?: PeerHello
}

function devError(code: DevError['code'], message: string, retryable = false): DevError {
  return { code, retryable, message }
}

function sameScope(left: Scope, right: Scope): boolean {
  return (
    left.accountId === right.accountId &&
    left.workspaceId === right.workspaceId &&
    left.runtimeNodeId === right.runtimeNodeId
  )
}

export type PeerRuntime = Readonly<{
  operations: readonly DevOperation[]
  /** Forgets what each machine said, so the next list asks again. */
  forget(machineId?: string): void
}>

export function registerPeerRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  direct: Pick<DirectMachines, 'list' | 'peerDev'>
  meta?: MachineMeta
  now?: () => number
}): PeerRuntime {
  const now = input.now ?? Date.now
  const seen = new Map<string, Seen>()

  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
  }

  const controlled = () =>
    input.direct.list().filter((machine) => {
      const direction = input.meta?.describe({ direct: machine.id }).direction
      return direction !== 'it-controls-this'
    })

  const machine = (machineId: string) => {
    const found = controlled().find((item) => item.id === machineId)
    if (!found) throw devError('not_found', 'no such machine')
    const name = input.meta?.describe({ direct: found.id }).nickname ?? found.name
    return { machine: found, name }
  }

  const call = async (machineId: string, request: PeerDevRequest) => {
    const { name } = machine(machineId)
    const answer = await input.direct.peerDev(machineId, request)
    if (answer.kind === 'refused' && (answer.reason === 'revoked' || answer.reason === 'no_grant'))
      seen.set(machineId, { at: now(), grant: 'revoked' })
    return unwrapPeerAnswer(answer, request.operation, name)
  }

  const hello = async (machineId: string): Promise<Seen> => {
    const answer = await input.direct.peerDev(machineId, {
      v: 1,
      operation: 'peer.hello',
      body: {},
    })
    if (answer.kind === 'refused') {
      if (answer.reason === 'revoked' || answer.reason === 'no_grant')
        return { at: now(), grant: 'revoked' }
      const last = seen.get(machineId)
      // Unreachable now: keep what it said last time, but ask again on the next list.
      return {
        at: 0,
        grant: last?.grant ?? 'unknown',
        ...(last?.hello ? { hello: last.hello } : {}),
      }
    }
    const parsed = answer.status === 200 ? parsePeerHello(answer.body) : undefined
    if (!parsed) return { at: now(), grant: 'unknown' }
    return { at: now(), grant: 'live', hello: parsed }
  }

  const list = async (refresh: boolean): Promise<PeerMachine[]> => {
    const machines = controlled()
    await Promise.all(
      machines.map(async (item) => {
        if (item.state === 'revoked') {
          seen.set(item.id, { at: now(), grant: 'revoked' })
          return
        }
        const last = seen.get(item.id)
        if (!refresh && last && now() - last.at < HELLO_TTL_MS) return
        seen.set(item.id, await hello(item.id))
      })
    )
    // A machine that claims this machine's scope, or another machine's, is never routed to.
    const nodes = new Map<string, number>()
    for (const item of machines) {
      const node = seen.get(item.id)?.hello?.scope.runtimeNodeId
      if (node) nodes.set(node, (nodes.get(node) ?? 0) + 1)
    }
    return machines.map((item) => {
      const state = seen.get(item.id)
      const helloScope = state?.hello?.scope
      const scopeOk =
        helloScope !== undefined &&
        helloScope.runtimeNodeId !== input.scope.runtimeNodeId &&
        nodes.get(helloScope.runtimeNodeId) === 1
      const grant: PeerMachine['grant'] =
        item.state === 'revoked'
          ? 'revoked'
          : state?.grant === 'live' && !scopeOk
            ? 'unknown'
            : (state?.grant ?? 'unknown')
      const described = input.meta?.describe({ direct: item.id }) ?? {}
      return {
        machineId: item.id,
        name: item.name,
        via: 'direct',
        state: item.state,
        grant,
        ...(grant === 'live' && state?.hello
          ? {
              access: state.hello.access,
              scope: state.hello.scope,
              label: state.hello.label,
              ...(state.hello.worktreeSessions ? { worktreeSessions: true as const } : {}),
              ...(state.hello.sandboxSessions ? { sandboxSessions: true as const } : {}),
            }
          : {}),
        // Which install answers there stays shown while the machine is out of reach.
        ...(state?.hello?.install ? { install: state.hello.install } : {}),
        ...(state && state.at > 0 ? { checkedAt: new Date(state.at).toISOString() } : {}),
        ...described,
      } as PeerMachine
    })
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.peer.list': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.list'].request(command.body)
      return { items: await list(body.refresh === true), observedAt: new Date(now()).toISOString() }
    },
    'dev.peer.projects': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.projects'].request(command.body)
      return call(body.machineId as string, {
        v: 1,
        operation: 'dev.project.list',
        body: {
          ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
          ...(body.limit !== undefined ? { limit: body.limit } : {}),
        },
      })
    },
    'dev.peer.sessions': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.sessions'].request(command.body)
      return call(body.machineId as string, {
        v: 1,
        operation: 'dev.session.list',
        body: {
          ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
          ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
          ...(body.limit !== undefined ? { limit: body.limit } : {}),
        },
      })
    },
    'dev.peer.worktrees': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.worktrees'].request(command.body)
      return call(body.machineId as string, {
        v: 1,
        operation: 'dev.worktree.list',
        body: {
          ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
          ...(body.cursor !== undefined ? { cursor: body.cursor } : {}),
          ...(body.limit !== undefined ? { limit: body.limit } : {}),
        },
      })
    },
    'dev.peer.exec': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.exec'].request(command.body)
      const operation = body.peerOperation
      // Only what a paired machine may be asked for; the machine checks the same list again.
      // Folder sync steps are this app's own (adea#317): the window never sends them itself.
      if (
        !isPeerDevOperation(operation) ||
        operation === 'peer.hello' ||
        operation.startsWith('peer.sync.')
      )
        throw devError('unsupported_capability', 'that operation cannot run on another machine')
      const resource = body.binding === undefined ? undefined : parsePeerResource(body.binding)
      if (body.binding !== undefined && !resource)
        throw devError('invalid_state', 'the resource binding is malformed')
      return call(body.machineId as string, {
        v: 1,
        operation,
        body: body.body as Record<string, unknown>,
        ...(resource ? { resource } : {}),
        // The window's key for a change it may send again; the machine scopes it to this app.
        ...(command.idempotencyKey !== undefined &&
        PEER_IDEMPOTENCY_KEY.test(command.idempotencyKey)
          ? { idempotencyKey: command.idempotencyKey }
          : {}),
      })
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  return {
    operations: Object.keys(handlers) as DevOperation[],
    forget: (machineId) => (machineId === undefined ? seen.clear() : seen.delete(machineId)),
  }
}
