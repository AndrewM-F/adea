/*
 * Settings › Machines › Harnesses (#332, #337): the harnesses on one machine, chosen by its stable
 * host id, with rescan, install and update on that machine. Onboarding (#334) reuses it.
 *
 * Every read and write is a Dev command in the selected machine's own scope. For this computer
 * that is the runtime's preference scope; for a paired or account machine it is the scope the
 * machine itself reported (`dev.peer.list`), so the window's peer router seals the command to that
 * machine and its own Dev Runtime runs discovery or the installer there. A machine that cannot be
 * resolved is never replaced by this computer: it reads as unavailable and every write is refused.
 *
 * Fencing: state is kept per machine id and each read carries a sequence number, so a reply that
 * lands after the person switched machines (or read again) never shows under another machine or
 * over a newer read; a reply from any runtime node but the target's own is discarded. A write
 * takes the target at the moment it is asked for and never follows a later switch. Each machine
 * has its own installer, so installs on two machines progress and fail independently.
 */
import type {
  DevError,
  DevReply,
  HarnessInstallStatus,
  PeerMachine,
  RuntimeConnectionInventorySnapshot,
  Scope,
  WorkspaceConnections,
} from '@adea-ai/types/dev-runtime'
import {
  devOperationMetadataFor_dev_harness_install,
  devOperationMetadataFor_dev_harness_installStatus,
  devOperationMetadataFor_dev_harness_inventory,
  devOperationMetadataFor_dev_harness_inventoryRefresh,
  devOperationMetadataFor_dev_harness_signIn,
  devOperationMetadataFor_dev_harness_update,
  devOperationMetadataFor_dev_harness_updateCheck,
  devOperationMetadataFor_dev_peer_list,
} from '@adea-ai/types/dev-runtime-operation-metadata'
import {
  buildHostHarnessInventory,
  guestHarnessInventoryUnavailable,
  type MachineHarnessInventory,
} from '@adea-ai/types/machine-harness'
import {
  LOCAL_FOLDER_HOST_ID,
  parseFolderHostId,
  type FolderHostId,
} from '@adea-ai/types/machine-host'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { createCurrentSignal } from '../current-signal'
import {
  createHarnessInstallController,
  type HarnessInstallController,
  type HarnessInstallPort,
} from '../harness-install'
import type { DevRuntimeService } from '../platform'
import { errorSentence } from './error-sentence'

/** The machine a harness command goes to, or why none can. */
export type MachineHarnessTarget =
  | Readonly<{
      kind: 'ready'
      machineId: FolderHostId
      scope: Scope
      /** This computer, the one running the window. */
      local: boolean
      /** `view`: this computer may read the machine but not change it. */
      access: 'full' | 'view'
      name?: string
    }>
  | Readonly<{
      kind: 'unavailable'
      machineId: FolderHostId
      reason:
        | 'invalid'
        | 'no_runtime'
        | 'ssh'
        | 'not_controlled'
        | 'pending'
        | 'revoked'
        | 'offline'
      message: string
    }>

type Execute = DevRuntimeService['execute']

async function run<T>(
  execute: Execute,
  metadata: BoundDevOperationMetadata,
  scope: Scope,
  body: Readonly<Record<string, unknown>>
): Promise<T> {
  const reply: DevReply = await execute(buildDevCommandFromMetadata(metadata, { scope, body }))
  if (!reply.ok) throw reply.error
  return reply.value as T
}

const sameNode = (left: Scope | undefined, right: Scope) =>
  left !== undefined && left.runtimeNodeId === right.runtimeNodeId

function messageOf(error: unknown, fallback: string): string {
  const typed = error as Partial<DevError> | null
  return (typeof typed?.message === 'string' && errorSentence(typed.message)) || fallback
}

/**
 * Resolves a host id to the scope its commands carry. Never falls back to this computer: a remote
 * id that is not a live, controlled machine is unavailable.
 */
export async function resolveMachineHarnessTarget(
  runtime: DevRuntimeService,
  machineId: FolderHostId
): Promise<MachineHarnessTarget> {
  const parsed = parseFolderHostId(machineId)
  if (!parsed)
    return { kind: 'unavailable', machineId, reason: 'invalid', message: 'Unknown machine.' }
  await runtime.ready?.catch(() => undefined)
  const self = runtime.preferenceScope?.()
  if (runtime.state().status !== 'ready' || !self)
    return {
      kind: 'unavailable',
      machineId,
      reason: 'no_runtime',
      message: 'Agents need the local runtime.',
    }
  if (parsed.kind === 'local' || (parsed.kind === 'device' && parsed.id === self.runtimeNodeId))
    return { kind: 'ready', machineId, scope: self, local: true, access: 'full' }
  if (parsed.kind === 'ssh')
    return {
      kind: 'unavailable',
      machineId,
      reason: 'ssh',
      message: 'Agents on an SSH machine are managed once ADEA runs there.',
    }
  let machines: readonly PeerMachine[] = []
  try {
    const page = await run<{ items: readonly PeerMachine[] }>(
      runtime.execute,
      devOperationMetadataFor_dev_peer_list,
      self,
      {}
    )
    machines = page?.items ?? []
  } catch (error) {
    return {
      kind: 'unavailable',
      machineId,
      reason: 'offline',
      message: messageOf(error, 'Couldn’t list your machines.'),
    }
  }
  const machine = machines.find((candidate) =>
    parsed.kind === 'direct'
      ? candidate.via === 'direct' && candidate.machineId === parsed.id
      : candidate.scope?.runtimeNodeId === parsed.id ||
        candidate.machineId === `account:${parsed.id}`
  )
  if (!machine)
    return {
      kind: 'unavailable',
      machineId,
      reason: 'not_controlled',
      message: 'This computer doesn’t control that machine.',
    }
  const name = machine.nickname ?? machine.label ?? machine.name
  if (machine.grant === 'pending')
    return {
      kind: 'unavailable',
      machineId,
      reason: 'pending',
      message: `Waiting for ${name} to allow this computer.`,
    }
  if (machine.grant === 'revoked')
    return {
      kind: 'unavailable',
      machineId,
      reason: 'revoked',
      message: `${name} no longer lets this computer control it.`,
    }
  if (machine.grant !== 'live' || !machine.scope || machine.state === 'unreachable')
    return { kind: 'unavailable', machineId, reason: 'offline', message: `${name} is offline.` }
  // A machine that answers with this computer's own node is this computer, read locally.
  if (machine.scope.runtimeNodeId === self.runtimeNodeId)
    return { kind: 'ready', machineId, scope: self, local: true, access: 'full' }
  return {
    kind: 'ready',
    machineId,
    scope: machine.scope,
    local: false,
    access: machine.access ?? 'view',
    name,
  }
}

/** One machine's harness view: what was last read for it, and what is running on it. */
export type MachineHarnessView = Readonly<{
  machineId: FolderHostId
  target?: MachineHarnessTarget
  inventory?: MachineHarnessInventory
  /** A read is in flight; whatever inventory is shown is the last one read. */
  loading: boolean
  readError?: string
  actionError?: string
  scanning: boolean
  /** The harnesses whose update is running on this machine; the others can update meanwhile. */
  updating?: readonly string[]
  signingIn?: string
}>

const emptyView = (machineId: FolderHostId): MachineHarnessView => ({
  machineId,
  loading: false,
  scanning: false,
})

const installerKey = (machineId: FolderHostId, scope: Scope) =>
  `${machineId}|${scope.runtimeNodeId}`

const SIGN_IN_HARNESSES: ReadonlySet<string> = new Set(['claude-code', 'codex'])

export function createMachineHarnessesController(input: {
  runtime: DevRuntimeService
  /** Overrides target resolution (tests, or a host that resolves machines itself). */
  resolveTarget?: (machineId: FolderHostId) => Promise<MachineHarnessTarget>
  /** Passed to each machine's installer (tests make polling instant). */
  sleep?: (ms: number) => Promise<void>
}) {
  const resolve =
    input.resolveTarget ?? ((machineId) => resolveMachineHarnessTarget(input.runtime, machineId))
  const execute: Execute = (command) => input.runtime.execute(command)
  const [views, setViews] = createCurrentSignal<Readonly<Record<string, MachineHarnessView>>>({})
  const [selected, setSelected] = createCurrentSignal<FolderHostId>(LOCAL_FOLDER_HOST_ID)
  const sequence = new Map<string, number>()
  const installers = new Map<string, HarnessInstallController>()
  /** The installers already asked for installs that were running before this page opened. */
  const resumed = new Set<HarnessInstallController>()
  /** What each machine last said about newest versions, shown while it checks again. */
  const lastUpdates = new Map<string, WorkspaceConnections['availableHarnesses']>()
  let signIns = 0

  const viewOf = (machineId: FolderHostId) => views()[machineId] ?? emptyView(machineId)
  const patch = (machineId: FolderHostId, change: Partial<MachineHarnessView>) =>
    setViews((current) => ({
      ...current,
      [machineId]: { ...(current[machineId] ?? emptyView(machineId)), ...change },
    }))
  const clear = (machineId: FolderHostId, key: 'readError' | 'actionError' | 'signingIn') =>
    setViews((current) => {
      const view = current[machineId]
      if (!view || view[key] === undefined) return current
      const { [key]: _dropped, ...rest } = view
      return { ...current, [machineId]: rest as MachineHarnessView }
    })
  /** Marks one harness's update as running on a machine, or done. */
  const markUpdating = (machineId: FolderHostId, harnessId: string, running: boolean) =>
    setViews((current) => {
      const view = current[machineId] ?? emptyView(machineId)
      const others = (view.updating ?? []).filter((id) => id !== harnessId)
      const updating = running ? [...others, harnessId] : others
      const { updating: _dropped, ...rest } = view
      return {
        ...current,
        [machineId]: updating.length > 0 ? { ...rest, updating } : (rest as MachineHarnessView),
      }
    })

  /** Reads one machine's inventory; a reply is kept only if it is still that machine's newest. */
  async function load(machineId: FolderHostId, options: { checkUpdates?: boolean } = {}) {
    const seq = (sequence.get(machineId) ?? 0) + 1
    sequence.set(machineId, seq)
    const current = () => sequence.get(machineId) === seq
    patch(machineId, { loading: true })
    const target = await resolve(machineId)
    if (!current()) return
    if (target.kind === 'ready') ensureInstaller(machineId, target.scope)
    patch(machineId, { target })
    if (target.kind !== 'ready') {
      patch(machineId, { loading: false })
      return
    }
    try {
      const snapshot = await run<RuntimeConnectionInventorySnapshot | undefined>(
        execute,
        devOperationMetadataFor_dev_harness_inventory,
        target.scope,
        {}
      )
      // Reads never probe: an unscanned machine answers with nothing until Rescan.
      const usable = snapshot && Array.isArray(snapshot.items) ? snapshot : undefined
      if (usable && !sameNode(usable.scope, target.scope))
        throw { message: 'Another machine answered. Try again.' }
      if (!current()) return
      const show = () => {
        const updates = lastUpdates.get(installerKey(machineId, target.scope))
        clear(machineId, 'readError')
        patch(machineId, {
          loading: false,
          inventory: {
            machineId,
            host: buildHostHarnessInventory({
              machineId,
              runtimeNodeId: target.scope.runtimeNodeId,
              ...(usable ? { snapshot: usable } : {}),
              ...(updates ? { updates } : {}),
            }),
            guest: guestHarnessInventoryUnavailable(machineId),
          },
        })
      }
      // The list never waits for the network the newest versions are read from.
      show()
      const installer = installers.get(installerKey(machineId, target.scope))
      if (installer && usable && !resumed.has(installer)) {
        resumed.add(installer)
        for (const entry of viewOf(machineId).inventory?.host.entries ?? [])
          if (entry.install === 'one_click') void installer.resume(entry.harnessId)
      }
      if (options.checkUpdates !== false && target.access === 'full' && usable) {
        // The newest versions come from that machine's network; offline or refused, none show.
        const updates = await run<WorkspaceConnections>(
          execute,
          devOperationMetadataFor_dev_harness_updateCheck,
          target.scope,
          {}
        ).catch(() => undefined)
        if (!current()) return
        const key = installerKey(machineId, target.scope)
        if (updates && sameNode(updates.scope, target.scope))
          lastUpdates.set(key, updates.availableHarnesses)
        else lastUpdates.delete(key)
        show()
      }
    } catch (error) {
      if (!current()) return
      patch(machineId, {
        loading: false,
        readError: messageOf(error, 'Couldn’t read the agents on this computer.'),
      })
    }
  }

  /** The selected machine's target, ready for a change, or why it cannot take one. */
  function writableTarget(
    machineId: FolderHostId
  ): Extract<MachineHarnessTarget, { kind: 'ready' }> | undefined {
    const view = viewOf(machineId)
    const target = view.target
    if (!target || target.machineId !== machineId) return undefined
    if (target.kind !== 'ready') {
      patch(machineId, { actionError: target.message })
      return undefined
    }
    if (target.access !== 'full') {
      patch(machineId, {
        actionError: `${target.name ?? 'That machine'} lets this computer view it, not change it.`,
      })
      return undefined
    }
    return target
  }

  // Made when a target resolves (outside any render), so a render only ever looks one up.
  const ensureInstaller = (machineId: FolderHostId, scope: Scope) => {
    const key = installerKey(machineId, scope)
    if (installers.has(key)) return
    // The port is bound to this machine's scope for good; a later switch never retargets it.
    const port: HarnessInstallPort = {
      install: (harnessId) =>
        run<HarnessInstallStatus>(execute, devOperationMetadataFor_dev_harness_install, scope, {
          harnessId,
        }),
      status: (harnessId) =>
        run<HarnessInstallStatus>(
          execute,
          devOperationMetadataFor_dev_harness_installStatus,
          scope,
          { harnessId }
        ),
    }
    installers.set(
      key,
      createHarnessInstallController(port, {
        onReady: () => void load(machineId),
        ...(input.sleep ? { sleep: input.sleep } : {}),
      })
    )
  }
  /** The machine's installer once its target resolved. Reactive through the machine's view. */
  const installerFor = (machineId: FolderHostId): HarnessInstallController | undefined => {
    const target = viewOf(machineId).target
    return target?.kind === 'ready'
      ? installers.get(installerKey(machineId, target.scope))
      : undefined
  }

  async function act(
    machineId: FolderHostId,
    change: (target: Extract<MachineHarnessTarget, { kind: 'ready' }>) => Promise<void>,
    fallback: string
  ) {
    const target = writableTarget(machineId)
    if (!target) return
    clear(machineId, 'actionError')
    try {
      await change(target)
    } catch (error) {
      patch(machineId, { actionError: messageOf(error, fallback) })
    }
    await load(machineId)
  }

  return {
    /** The machine whose page is open. */
    selected,
    /** Opens a machine: shows what was last read for it at once, then reads it again. */
    select(machineId: FolderHostId) {
      setSelected(machineId)
      void load(machineId)
    },
    /** The selected machine's view. Reactive. */
    view: (): MachineHarnessView => viewOf(selected()),
    /** Any machine's view, for onboarding's per-host status. Reactive. */
    viewFor: viewOf,
    /** The installer for the selected machine; undefined until its target resolved. */
    installer: (): HarnessInstallController | undefined => installerFor(selected()),
    installerFor,
    /** Reads the selected machine again. */
    refresh: () => load(selected()),
    load,
    /** Runs discovery on the selected machine, then reads it again. */
    rescan(machineId: FolderHostId = selected()) {
      if (viewOf(machineId).scanning) return Promise.resolve()
      patch(machineId, { scanning: true })
      return act(
        machineId,
        async (target) => {
          await run(execute, devOperationMetadataFor_dev_harness_inventoryRefresh, target.scope, {})
        },
        'The rescan did not complete.'
      ).finally(() => patch(machineId, { scanning: false }))
    },
    /** Installs a harness on the selected machine with its own official installer. */
    async install(harnessId: string, machineId: FolderHostId = selected()) {
      if (!writableTarget(machineId)) return undefined
      clear(machineId, 'actionError')
      return installerFor(machineId)?.install(harnessId)
    },
    /** Runs a harness's own update command on the selected machine. */
    update(harnessId: string, machineId: FolderHostId = selected()) {
      // Only this harness waits: others update alongside it (the host orders runs of one manager).
      if (viewOf(machineId).updating?.includes(harnessId)) return Promise.resolve()
      markUpdating(machineId, harnessId, true)
      return act(
        machineId,
        async (target) => {
          await run(execute, devOperationMetadataFor_dev_harness_update, target.scope, {
            harnessId,
          })
        },
        'The update did not complete.'
      ).finally(() => markUpdating(machineId, harnessId, false))
    },
    /**
     * Whether `harnessId` can be signed in from here: only on this computer, since a harness's
     * own sign-in opens a browser on the machine it runs on.
     */
    canSignIn(harnessId: string, machineId: FolderHostId = selected()) {
      const target = viewOf(machineId).target
      return target?.kind === 'ready' && target.local && SIGN_IN_HARNESSES.has(harnessId)
    },
    /** Runs the harness's own sign-in on this computer. */
    signIn(harnessId: string, machineId: FolderHostId = selected()) {
      const target = viewOf(machineId).target
      if (target?.kind !== 'ready' || !target.local || !SIGN_IN_HARNESSES.has(harnessId))
        return Promise.resolve()
      // Pressing it again starts over: the host ends the sign-in left open in the browser, and
      // that one's outcome is no longer the person's.
      const attempt = ++signIns
      patch(machineId, { signingIn: harnessId })
      return act(
        machineId,
        async (ready) => {
          try {
            await run(execute, devOperationMetadataFor_dev_harness_signIn, ready.scope, {
              harnessId,
            })
          } catch (error) {
            if (attempt === signIns) throw error
          }
        },
        'The sign-in did not complete.'
      ).finally(() => {
        if (attempt === signIns) clear(machineId, 'signingIn')
      })
    },
  }
}

export type MachineHarnessesController = ReturnType<typeof createMachineHarnessesController>
