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
  PortRecord,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  unwrapPeerAnswer,
  type PeerDevAnswer,
} from '../../../../../../packages/types/src/peer-dev-answer'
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
import { randomUUID } from 'node:crypto'
import { createPreviewSlots, startDirectPreview } from '../peer/preview-controller'
import { parsePlacementPlan, planDirectPlacement, type PlacementProof } from './placement-plan'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

/** How long one machine's `peer.hello` answer stands before the list asks again. */
const HELLO_TTL_MS = 30_000

type Seen = {
  at: number
  grant: PeerMachine['grant']
  hello?: PeerHello
}

function placementRefusal(answer: PeerDevAnswer, name: string): DevError | undefined {
  if (answer.kind === 'refused')
    return answer.reason === 'busy'
      ? devError('limit_exceeded', `${name} is busy. Compare machines again.`, true)
      : undefined
  const refusal = answer.body as { code?: unknown } | null
  switch (answer.status) {
    case 403:
      return devError(
        'permission_denied',
        `Full Direct access to ${name} is required for placement.`
      )
    case 404:
      return devError('not_found', `The selected checkout is unavailable on ${name}.`)
    case 429:
      return devError('limit_exceeded', `${name} is busy. Compare machines again.`, true)
    case 409:
      if (refusal?.code === 'checkout_not_equivalent')
        return devError('incompatible', `The checkout on ${name} is not eligible for placement.`)
      if (refusal?.code === 'checkout_changed')
        return devError('plan_stale', `The checkout on ${name} changed. Compare machines again.`)
      if (refusal?.code === 'placement_capability_changed')
        return devError(
          'capability_unavailable',
          `Placement requirements changed on ${name}. Compare machines again.`
        )
  }
}

/** The previews this app keeps open at once, and how long one without a page counts as in use. */
const MAX_PREVIEWS = 4
const PREVIEW_UNUSED_MS = 60_000

export type PeerRuntime = Readonly<{
  operations: readonly DevOperation[]
  /** Forgets what each machine said, so the next list asks again. */
  forget(machineId?: string): void
  dispose(): void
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
  const previews = new Map<string, Awaited<ReturnType<typeof startDirectPreview>>>()
  const previewSlots = new Map<string, ReturnType<typeof createPreviewSlots>>()
  let pendingPreviews = 0
  let pendingPlans = 0
  const placementApprovals = new Map<string, { proof: PlacementProof; expiresAt: number }>()
  let disposed = false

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
    if (
      request.operation === 'peer.placement.inspect' ||
      request.operation === 'peer.placement.start'
    ) {
      const error = placementRefusal(answer, name)
      if (error) throw error
    }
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
      if (answer.reason === 'outdated') return { at: now(), grant: 'unknown' }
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
              ...(state.hello.usageLimits ? { usageLimits: true as const } : {}),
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
    'dev.peer.placementPlan': async (command) => {
      requireScope(command)
      if (disposed) throw devError('remote_unavailable', 'The Direct client has closed.')
      const body = devOperationDecoders['dev.peer.placementPlan'].request(command.body)
      const plan = parsePlacementPlan(body.plan)
      if (!plan)
        throw devError('invalid_state', 'Select registered Direct machine checkouts for placement.')
      if (pendingPlans >= 2)
        throw devError('limit_exceeded', 'Too many placement plans in progress.', true)
      pendingPlans += 1
      try {
        const planned = await planDirectPlacement(
          plan,
          (target) =>
            call(target.machineId, {
              v: 1,
              operation: 'peer.placement.inspect',
              body: { worktreeId: target.worktreeId },
            }),
          now
        )
        if (disposed) throw devError('remote_unavailable', 'The Direct client has closed.')
        if (!planned.proof) return planned.visible
        for (const [key, value] of placementApprovals)
          if (value.expiresAt <= now()) placementApprovals.delete(key)
        if (placementApprovals.size >= 32)
          placementApprovals.delete(placementApprovals.keys().next().value!)
        const placementId = randomUUID()
        placementApprovals.set(placementId, { proof: planned.proof, expiresAt: now() + 30_000 })
        return { ...planned.visible, placementId }
      } finally {
        pendingPlans -= 1
      }
    },
    'dev.peer.placementStart': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.peer.placementStart'].request(command.body)
      const placementId = body.placementId as string
      const approval = placementApprovals.get(placementId)
      placementApprovals.delete(placementId)
      if (disposed || !approval || approval.expiresAt <= now())
        throw devError('invalid_state', 'Refresh the placement plan before starting a session.')
      const { machineId, ...proof } = approval.proof
      const answer = await call(machineId, {
        v: 1,
        operation: 'peer.placement.start',
        body: { ...proof, operationId: placementId },
      })
      const created = answer as {
        sessionId: string
        projectId: string
        worktreeId: string
        generation: number
        mode: string
      }
      if (
        !created ||
        typeof created.sessionId !== 'string' ||
        !created.sessionId ||
        typeof created.projectId !== 'string' ||
        !created.projectId ||
        typeof created.worktreeId !== 'string' ||
        !created.worktreeId ||
        !Number.isSafeInteger(created.generation) ||
        created.generation < 1 ||
        created.mode !== proof.mode ||
        (proof.mode === 'worktree'
          ? created.worktreeId === proof.worktreeId
          : created.worktreeId !== proof.worktreeId)
      )
        throw devError(
          'corrupt_state',
          'Check the selected machine. It returned an invalid session.'
        )
      return {
        machineId,
        sessionId: created.sessionId,
        projectId: created.projectId,
        worktreeId: created.worktreeId,
        generation: created.generation,
        mode: created.mode,
      }
    },
    'dev.peer.previewOpen': async (command) => {
      requireScope(command)
      // A window that closed or reloaded never says its previews are done with: the one no page has
      // been connected to for longest makes room.
      if (previews.size + pendingPreviews >= MAX_PREVIEWS) {
        const [oldest] = [...previews]
          .flatMap(([id, preview]) => {
            const since = preview.unusedSince()
            return since !== undefined && Date.now() - since > PREVIEW_UNUSED_MS
              ? [{ id, preview, since }]
              : []
          })
          .toSorted((left, right) => left.since - right.since)
        oldest?.preview.close()
        if (oldest) previews.delete(oldest.id)
      }
      if (disposed || previews.size + pendingPreviews >= MAX_PREVIEWS)
        throw devError('limit_exceeded', 'Close an existing remote preview first.')
      const body = devOperationDecoders['dev.peer.previewOpen'].request(command.body)
      const machineId = body.machineId as string
      const runtimeSessionId = body.runtimeSessionId as string
      const worktreeId = body.worktreeId as string
      const listenerId = body.listenerId as string
      machine(machineId)
      pendingPreviews += 1
      try {
        const bound = await hello(machineId)
        if (!bound.hello || bound.hello.access !== 'full' || bound.grant !== 'live')
          throw devError('permission_denied', 'Full Direct access is required for preview.')
        const scope = bound.hello.scope
        const page = (await call(machineId, {
          v: 1,
          operation: 'dev.resources.ports',
          body: { runtimeSessionId, worktreeId, limit: 500 },
        })) as { items?: PortRecord[] } | null
        const port = Array.isArray(page?.items)
          ? page.items.find(
              (entry) =>
                entry.id === listenerId &&
                entry.runtimeSessionId === runtimeSessionId &&
                entry.scope &&
                sameScope(entry.scope, scope) &&
                entry.owner === 'adea' &&
                entry.state === 'observed' &&
                entry.protocol === 'tcp'
            )
          : undefined
        if (!port)
          throw devError('not_found', 'Refresh the session ports before opening a preview.')
        let slots = previewSlots.get(machineId)
        if (!slots) previewSlots.set(machineId, (slots = createPreviewSlots()))
        const preview = await startDirectPreview({
          slots,
          guestPort: port.port,
          selection: { runtimeSessionId, worktreeId, listenerId },
          call: (request) => call(machineId, request),
        })
        if (disposed) {
          preview.close()
          throw devError('invalid_state', 'The preview context closed.')
        }
        const id = randomUUID()
        previews.set(id, preview)
        return { id, url: preview.url }
      } finally {
        pendingPreviews -= 1
      }
    },
    'dev.peer.previewClose': async (command) => {
      requireScope(command)
      const { previewId } = devOperationDecoders['dev.peer.previewClose'].request(command.body)
      const id = previewId as string
      previews.get(id)?.close()
      previews.delete(id)
      return { closed: true }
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
        operation.startsWith('peer.sync.') ||
        operation.startsWith('peer.preview.') ||
        operation === 'peer.placement.start'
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
    dispose() {
      disposed = true
      for (const preview of previews.values()) preview.close()
      previews.clear()
      placementApprovals.clear()
    },
  }
}
