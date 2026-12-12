// dev.machine.grantList, grantRevoke, grantSet, octyGet, octySet and linkList (adea#313): who can
// control this machine, who can use each of its SSH machines through it, Octy's access here, and
// the machines this app controls.
//
// Grants come from two stores on this machine: the desktop app's own (account grants, recorded by
// the relay keyring work) and, when one runs here, `adea serve`'s (its direct pairings). Each
// store has one writer: the desktop revokes its own grants directly, and asks serve to revoke one
// of its grants through the same request file `adea sessions revoke` writes, so serve also takes
// the key out of its signed keyring.
//
// Grants on SSH machines (`target`) are always the desktop app's own: this app holds the SSH key
// and runs the work, so it is the one that checks them (peer-host.ts), whichever route the
// controller came in by. A target grant counts only while its controller still holds the live
// grant on this machine it was made from, and not one approved again since.
import type {
  DevCommand,
  DevError,
  DevOperation,
  MachineControlGrant,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import { sshFolderHostId } from '../../../../../../packages/types/src/machine-host'
import { requestRelayRevocation } from '../../cli/state'
import {
  controlGrantsPath,
  ControlGrantStoreError,
  createControlGrantStore,
  isSshTarget,
  octyPeerId,
  type ControlGrant,
  type ControlGrantStore,
  type SshTarget,
} from '../../pi-device/control-grants'
import type { DirectMachines } from '../../pi-device/direct-machines'
import { octyAccess, setOctyAccess } from '../../pi-device/octy-gate'
import type { ChannelAuthority } from '../channel/authority'

/** One store of grants and how a grant in it is revoked. */
export type ControlGrantSource = Readonly<{
  store: ControlGrantStore
  revoke: (grant: ControlGrant) => Promise<ControlGrant>
}>

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * The grant stores on this machine: the app's own, and `adea serve`'s when its data directory is
 * named. `serveWaitMs` is how long a revocation waits for serve to apply it.
 */
export function controlGrantSources(
  input: Readonly<{ dataDir: string; serveDataDir?: string; serveWaitMs?: number }>
): ControlGrantSource[] {
  const own = createControlGrantStore({ path: controlGrantsPath(input.dataDir) })
  const sources: ControlGrantSource[] = [
    { store: own, revoke: async (grant) => own.revoke(grant.id) },
  ]
  const serveDataDir = input.serveDataDir
  if (serveDataDir && serveDataDir !== input.dataDir) {
    const serve = createControlGrantStore({ path: controlGrantsPath(serveDataDir) })
    sources.push({
      store: serve,
      revoke: async (grant) => {
        // Serve owns its file and its keyring: it revokes both on its next round.
        if (!grant.peerCode || !requestRelayRevocation(serveDataDir, grant.peerCode))
          throw devError(
            'invalid_state',
            'adea serve does not list that grant: run adea sessions on this machine'
          )
        const deadline = Date.now() + (input.serveWaitMs ?? 3_000)
        for (;;) {
          const latest = serve.list().find((entry) => entry.id === grant.id)
          if (latest?.revokedAt || Date.now() >= deadline) return latest ?? grant
          await sleep(200)
        }
      },
    })
  }
  return sources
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

/**
 * The live grant on this machine a target grant extends: the same peer's, granted no later than
 * it. A controller approved again after the target grant was made starts with no SSH reach.
 */
function controllerOf(
  grants: readonly ControlGrant[],
  target: ControlGrant
): ControlGrant | undefined {
  return grants
    .filter(
      (grant) =>
        grant.peerId === target.peerId &&
        grant.target === undefined &&
        grant.revokedAt === undefined &&
        grant.grantedAt <= target.grantedAt
    )
    .at(-1)
}

/**
 * What a peer may do on one SSH machine through this one: the narrower of its grant there and its
 * grant here; undefined when it holds no live grant there, or its grant here is gone or newer.
 */
export function sshTargetAccess(
  sources: readonly ControlGrantSource[],
  peerId: string,
  target: SshTarget
): ControlGrant['access'] | undefined {
  const own = sources[0]?.store
  const grant = own?.findOn(peerId, target)
  if (!grant) return undefined
  const controller = controllerOf(
    sources.flatMap((source) => source.store.list()),
    grant
  )
  if (!controller) return undefined
  return controller.access === 'full' && grant.access === 'full' ? 'full' : 'view'
}

/** The window's view of a grant: no workspace or peer key ids. */
function summary(grant: ControlGrant, controllerGrantId?: string): MachineControlGrant {
  return {
    id: grant.id,
    peerLabel: grant.peerLabel,
    ...(grant.peerCode ? { peerCode: grant.peerCode } : {}),
    // A direct or SSH peer is always another machine; an account grant says which it is.
    ...(grant.peerKind || grant.via !== 'account'
      ? { peerKind: grant.peerKind ?? ('machine' as const) }
      : {}),
    access: grant.access,
    direction: grant.direction,
    via: grant.via,
    grantedAt: grant.grantedAt,
    ...(grant.target ? { target: grant.target } : {}),
    ...(controllerGrantId ? { controllerGrantId } : {}),
    ...(grant.migrated ? { migrated: true as const } : {}),
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
  }
}

export function registerControlLinksRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  /** The app's own store first: it holds every grant on an SSH machine. */
  grants: readonly ControlGrantSource[]
  direct?: DirectMachines
  /** The SSH machines this computer has added, by name; absent, none can be granted. */
  sshMachines?: () => Promise<readonly string[]>
  now?: () => number
}): readonly DevOperation[] {
  const now = input.now ?? Date.now
  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw devError('channel_unauthorized', 'machines are not authorized for this scope')
  }
  const listAll = (): { source: ControlGrantSource; grant: ControlGrant }[] => {
    try {
      return input.grants.flatMap((source) =>
        source.store.list().map((grant) => ({ source, grant }))
      )
    } catch (error) {
      if (error instanceof ControlGrantStoreError)
        throw devError('corrupt_state', 'the control grants file cannot be read')
      throw error
    }
  }

  /** A store call, its unreadable file reported as the window reads it. */
  const storeCall = <T>(run: () => T): T => {
    try {
      return run()
    } catch (error) {
      if (error instanceof ControlGrantStoreError)
        throw devError('corrupt_state', 'the control grants file cannot be read')
      throw error
    }
  }

  const targetOf = (value: string): SshTarget => {
    if (!isSshTarget(value)) throw devError('not_found', 'no SSH machine has that id')
    return value
  }
  /** A target grant as the window sees it: with its controller's id, while it still counts. */
  const targetSummary = (grants: readonly ControlGrant[], grant: ControlGrant) => {
    const controller = controllerOf(grants, grant)
    return summary(grant, controller?.id)
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.grantList': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.grantList'].request(command.body)
      const all = listAll().map(({ grant }) => grant)
      // Without a target: who can control this machine, as before targets. With one: the live
      // grants on that SSH machine whose controller still holds this machine's grant.
      const target = body.target === undefined ? undefined : targetOf(body.target as string)
      const items = target
        ? all
            .filter((grant) => grant.target === target && grant.revokedAt === undefined)
            .map((grant) => targetSummary(all, grant))
            .filter((grant) => grant.controllerGrantId !== undefined)
        : all.filter((grant) => grant.target === undefined).map((grant) => summary(grant))
      return {
        items: items.toSorted((a, b) => a.grantedAt.localeCompare(b.grantedAt)),
        observedAt: new Date(now()).toISOString(),
      }
    },
    'dev.machine.grantRevoke': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.grantRevoke'].request(command.body)
      const found = listAll().find(({ grant }) => grant.id === body.id)
      if (!found) throw devError('not_found', 'no grant has that id')
      if (found.grant.revokedAt) return summary(found.grant)
      const revoked = await found.source.revoke(found.grant)
      // A controller revoked here loses its SSH machines too, so approving it again later never
      // brings back reach it was given before.
      if (found.grant.target === undefined && revoked.revokedAt) {
        const own = input.grants[0]!.store
        for (const grant of own.list())
          if (grant.target && grant.peerId === revoked.peerId && grant.revokedAt === undefined)
            own.revoke(grant.id)
      }
      return summary(revoked)
    },
    'dev.machine.grantSet': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.grantSet'].request(command.body)
      // The decoder checked both: a bounded string, and full or view.
      const target = targetOf(body.target as string)
      const access = body.access as ControlGrant['access']
      const names = await input.sshMachines?.().catch(() => undefined)
      if (!names)
        throw devError('unavailable', 'SSH machines are not available on this computer', true)
      if (!names.some((name) => sshFolderHostId(name) === target))
        throw devError('not_found', 'no SSH machine has that id')
      const controller = listAll().find(({ grant }) => grant.id === body.grantId)?.grant
      if (!controller || controller.target !== undefined)
        throw devError('not_found', 'no grant has that id')
      if (controller.revokedAt) throw devError('invalid_state', 'that access was revoked')
      if (controller.access === 'view' && access === 'full')
        throw devError('invalid_state', 'it can only view this machine')
      let granted: ControlGrant
      try {
        granted = input.grants[0]!.store.grantOn(controller, target, access)
      } catch (error) {
        if (error instanceof ControlGrantStoreError)
          throw devError('corrupt_state', 'the control grants file cannot be read')
        throw error
      }
      return summary(granted, controller.id)
    },
    // Octy's own grant here (adea#313), kept under the workspace whatever machine runs Octy.
    // Peers may read it (Settings › Octy › Machines on their side); only this machine changes it.
    'dev.machine.octyGet': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.octyGet'].request(command.body)
      return storeCall(() => octyAccess(input.grants[0]!.store, body.workspaceId as string))
    },
    'dev.machine.octySet': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.octySet'].request(command.body)
      const workspaceId = body.workspaceId as string
      const access = body.access as 'off' | ControlGrant['access']
      const own = input.grants[0]!.store
      return storeCall(() => {
        const before = octyAccess(own, workspaceId)
        const carried = before.grantId
          ? own
              .list()
              .filter(
                (grant) =>
                  grant.target !== undefined &&
                  grant.revokedAt === undefined &&
                  grant.peerId === octyPeerId(workspaceId)
              )
          : []
        const after = setOctyAccess(own, workspaceId, access)
        if (after.grantId === before.grantId) return after
        // A grant made again here would leave Octy's SSH machines behind: carry them onto it, never
        // wider than it. Off revokes them with it.
        const controller = after.grantId
          ? own.list().find((grant) => grant.id === after.grantId)
          : undefined
        for (const grant of carried)
          if (controller) own.grantOn(controller, grant.target!, grant.access)
          else own.revoke(grant.id)
        return after
      })
    },
    'dev.machine.linkList': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.linkList'].request(command.body)
      let items
      try {
        items = input.direct?.links() ?? []
      } catch {
        throw devError('corrupt_state', 'the paired machines file cannot be read')
      }
      return { items, observedAt: new Date(now()).toISOString() }
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)
  return Object.keys(handlers) as DevOperation[]
}
