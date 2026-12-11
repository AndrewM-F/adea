// dev.machine.grantList, grantRevoke and linkList (adea#313): who can control this machine, and
// the machines this app controls.
//
// Grants come from two stores on this machine: the desktop app's own (account grants, recorded by
// the relay keyring work) and, when one runs here, `adea serve`'s (its direct pairings). Each
// store has one writer: the desktop revokes its own grants directly, and asks serve to revoke one
// of its grants through the same request file `adea sessions revoke` writes, so serve also takes
// the key out of its signed keyring.
import type {
  DevCommand,
  DevError,
  DevOperation,
  MachineControlGrant,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import { requestRelayRevocation } from '../../cli/state'
import {
  controlGrantsPath,
  ControlGrantStoreError,
  createControlGrantStore,
  type ControlGrant,
  type ControlGrantStore,
} from '../../pi-device/control-grants'
import type { DirectMachines } from '../../pi-device/direct-machines'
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

/** The window's view of a grant: no workspace or peer key ids. */
function summary(grant: ControlGrant): MachineControlGrant {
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
    ...(grant.migrated ? { migrated: true as const } : {}),
    ...(grant.revokedAt ? { revokedAt: grant.revokedAt } : {}),
  }
}

export function registerControlLinksRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  grants: readonly ControlGrantSource[]
  direct?: DirectMachines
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

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.machine.grantList': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.machine.grantList'].request(command.body)
      return {
        items: listAll()
          .map(({ grant }) => summary(grant))
          .toSorted((a, b) => a.grantedAt.localeCompare(b.grantedAt)),
        observedAt: new Date(now()).toISOString(),
      }
    },
    'dev.machine.grantRevoke': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.machine.grantRevoke'].request(command.body)
      const found = listAll().find(({ grant }) => grant.id === body.id)
      if (!found) throw devError('not_found', 'no grant has that id')
      if (found.grant.revokedAt) return summary(found.grant)
      return summary(await found.source.revoke(found.grant))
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
