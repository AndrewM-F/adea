// Workspace connections client bridge (ADR 0012).
//
// Adapts the authenticated Dev Runtime command path to the settings pane's
// `WorkspaceConnectionsService`. Every command is built against the runtime's
// own authoritative scope (the active workspace's device scope) and every
// success value passes the strict provider-owned decoders before it reaches
// the view; a value that fails strict decode fails closed as `corrupt_state`.
// Only ids and labels cross this boundary — the runtime never serves secret
// material and this module never asks for it.
import { buildDevCommand } from '@adea-ai/dev-view/browser'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type {
  CredentialRef,
  DevError,
  DevOperation,
  HarnessAccountProfile,
  WorkspaceConnections,
} from '@adea-ai/types/dev-runtime'
import {
  decodeCredentialRef,
  decodeHarnessAccountProfile,
  decodeWorkspaceConnections,
} from '@adea-ai/types/dev-runtime-registry-dto'
import { decodeHarnessInstallStatus } from '@adea-ai/types/dev-runtime'
import type {
  HarnessLaunchDefaultsState,
  WorkspaceConnectionsService,
  WorkspaceConnectionsSnapshot,
} from '@adea-ai/workspace-ui/platform'

/** Bounded page walk: a device vault and profile store are small by design. */
const MAX_PAGES = 10

type ConnectionsError = Readonly<{ code: DevError['code']; message: string }>
type ExecuteCommand = (
  operation: DevOperation,
  body: Readonly<Record<string, unknown>>
) => Promise<unknown>
type PageOperation = 'dev.harness.accountProfiles.list' | 'dev.repo.credentialRefs'

function unavailable(message: string): ConnectionsError {
  return { code: 'capability_unavailable', message }
}

function corruptConnections(): never {
  throw {
    code: 'corrupt_state',
    message: 'workspace connections failed strict decoding',
  } satisfies ConnectionsError
}

function strict<T>(decode: (value: unknown) => T, value: unknown): T {
  try {
    return decode(value)
  } catch {
    return corruptConnections()
  }
}

/** Decode one page's items behind a single try/catch instead of one per item. */
function decodePageItems<T>(items: readonly unknown[], decodeItem: (value: unknown) => T): T[] {
  const decoded: T[] = []
  try {
    for (let index = 0; index < items.length; index += 1) decoded.push(decodeItem(items[index]))
  } catch {
    corruptConnections()
  }
  return decoded
}

async function awaitReady(runtime: DevRuntimeService): Promise<void> {
  const ready = runtime.ready
  if (ready === undefined) return
  try {
    await ready
  } catch {
    // The availability check in execute() reports a failed bind as unavailable.
  }
}

async function pages<T>(
  execute: ExecuteCommand,
  operation: PageOperation,
  decodeItem: (value: unknown) => T
): Promise<T[]> {
  let items: T[] | undefined
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const value = (await execute(operation, cursor === undefined ? {} : { cursor })) as
      | { items?: unknown; nextCursor?: unknown }
      | null
      | undefined
    if (!value || !Array.isArray(value.items))
      throw { code: 'corrupt_state', message: 'listing failed strict decoding' }
    const decoded = decodePageItems(value.items, decodeItem)
    if (items === undefined) items = decoded
    else {
      for (let index = 0; index < decoded.length; index += 1) items.push(decoded[index]!)
    }
    if (typeof value.nextCursor !== 'string') return items
    cursor = value.nextCursor
  }
  return items ?? []
}

/** The stored launch defaults from a `dev.harness.launchDefaults` reply, strictly checked. */
function launchDefaultsState(value: unknown): HarnessLaunchDefaultsState {
  const reply = value as Partial<Record<keyof HarnessLaunchDefaultsState, unknown>> | null
  if (
    !reply ||
    typeof reply.skipPermissions !== 'boolean' ||
    typeof reply.fullscreen !== 'boolean' ||
    typeof reply.version !== 'number' ||
    !Array.isArray(reply.extraFlags)
  )
    throw { code: 'corrupt_state', message: 'launch defaults failed strict decoding' }
  for (let index = 0; index < reply.extraFlags.length; index += 1) {
    const entry = reply.extraFlags[index] as { family?: unknown; flags?: unknown }
    if (typeof entry.family !== 'string' || typeof entry.flags !== 'string')
      throw { code: 'corrupt_state', message: 'launch defaults failed strict decoding' }
  }
  return {
    skipPermissions: reply.skipPermissions,
    fullscreen: reply.fullscreen,
    extraFlags: reply.extraFlags as HarnessLaunchDefaultsState['extraFlags'],
    version: reply.version,
  }
}

export function createDesktopWorkspaceConnectionsService(
  runtime: DevRuntimeService
): WorkspaceConnectionsService {
  let loadEpoch = 0
  let pendingLoad:
    | Readonly<{ epoch: number; promise: Promise<WorkspaceConnectionsSnapshot> }>
    | undefined
  let pendingCheck: Readonly<{ epoch: number; promise: Promise<WorkspaceConnections> }> | undefined

  async function execute(
    operation: DevOperation,
    body: Readonly<Record<string, unknown>>
  ): Promise<unknown> {
    const scope = runtime.preferenceScope?.()
    if (runtime.state().status !== 'ready' || !scope)
      throw unavailable('the desktop runtime is not connected for this workspace')
    const reply = await runtime.execute(buildDevCommand({ operation, scope, body }))
    if (!reply.ok) throw reply.error
    return reply.value
  }

  const readConnections = async (): Promise<WorkspaceConnections> =>
    strict(decodeWorkspaceConnections, await execute('dev.connections.get', {}))

  const loadSnapshot = async (epoch: number): Promise<WorkspaceConnectionsSnapshot> => {
    try {
      await awaitReady(runtime)
      const [connections, profiles, credentialRefs] = await Promise.all([
        readConnections(),
        pages<HarnessAccountProfile>(
          execute,
          'dev.harness.accountProfiles.list',
          decodeHarnessAccountProfile
        ),
        pages<CredentialRef>(execute, 'dev.repo.credentialRefs', decodeCredentialRef),
      ])
      return { connections, profiles, credentialRefs }
    } finally {
      if (pendingLoad?.epoch === epoch) pendingLoad = undefined
    }
  }

  const checkOnce = async (epoch: number): Promise<WorkspaceConnections> => {
    try {
      await awaitReady(runtime)
      return strict(decodeWorkspaceConnections, await execute('dev.harness.updateCheck', {}))
    } finally {
      loadEpoch += 1
      if (pendingCheck?.epoch === epoch) pendingCheck = undefined
    }
  }

  return Object.freeze({
    load() {
      if (pendingLoad !== undefined && pendingLoad.epoch === loadEpoch) return pendingLoad.promise
      const epoch = loadEpoch
      const promise = loadSnapshot(epoch)
      pendingLoad = { epoch, promise }
      return promise
    },
    async setGitHosting(input) {
      const body = {
        host: input.host,
        credentialRefId: input.credentialRefId,
        expectedVersion: input.expectedVersion,
      }
      loadEpoch += 1
      try {
        await awaitReady(runtime)
        return strict(
          decodeWorkspaceConnections,
          await execute('dev.connections.setGitHosting', body)
        )
      } finally {
        loadEpoch += 1
      }
    },
    async setHarnessAccount(input) {
      const body = {
        harnessId: input.harnessId,
        profileId: input.profileId,
        expectedVersion: input.expectedVersion,
      }
      loadEpoch += 1
      try {
        await awaitReady(runtime)
        return strict(
          decodeWorkspaceConnections,
          await execute('dev.connections.setHarnessAccount', body)
        )
      } finally {
        loadEpoch += 1
      }
    },
    async createAccountProfile(input) {
      const body = {
        harnessId: input.harnessId,
        label: input.label,
        credentialRefId: input.credentialRefId,
      }
      loadEpoch += 1
      try {
        await awaitReady(runtime)
        return strict(
          decodeHarnessAccountProfile,
          await execute('dev.harness.accountProfiles.create', body)
        )
      } finally {
        loadEpoch += 1
      }
    },
    checkHarnessUpdates() {
      if (pendingCheck !== undefined && pendingCheck.epoch === loadEpoch)
        return pendingCheck.promise
      loadEpoch += 1
      const epoch = loadEpoch
      const promise = checkOnce(epoch)
      pendingCheck = { epoch, promise }
      return promise
    },
    async updateHarness(input) {
      const body = { harnessId: input.harnessId }
      loadEpoch += 1
      try {
        await awaitReady(runtime)
        return strict(decodeWorkspaceConnections, await execute('dev.harness.update', body))
      } finally {
        loadEpoch += 1
      }
    },
    launchDefaults: {
      read: async () => {
        await awaitReady(runtime)
        return launchDefaultsState(await execute('dev.harness.launchDefaults', {}))
      },
      update: async (input) => {
        const body: Record<string, unknown> = {}
        if (input.skipPermissions !== undefined) body.skipPermissions = input.skipPermissions
        if (input.fullscreen !== undefined) body.fullscreen = input.fullscreen
        if (input.extraFlags) {
          body.family = input.extraFlags.family
          body.extraFlags = input.extraFlags.flags
        }
        body.expectedVersion = input.expectedVersion
        await awaitReady(runtime)
        return launchDefaultsState(await execute('dev.harness.launchDefaultsUpdate', body))
      },
    },
    installHarness: {
      install: async (harnessId) => {
        loadEpoch += 1
        try {
          await awaitReady(runtime)
          return decodeHarnessInstallStatus(await execute('dev.harness.install', { harnessId }))
        } finally {
          loadEpoch += 1
        }
      },
      status: async (harnessId) => {
        await awaitReady(runtime)
        const status = decodeHarnessInstallStatus(
          await execute('dev.harness.installStatus', { harnessId })
        )
        // A finished install changes what a load lists, so the next one joins no read from before it.
        if (status.state !== 'installing') loadEpoch += 1
        return status
      },
    },
  })
}
