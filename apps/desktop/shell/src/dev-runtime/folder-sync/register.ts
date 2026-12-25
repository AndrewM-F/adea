// dev.sync.list, dev.sync.set and dev.sync.now (adea#317): the folder pairs Settings › Sync shows
// and changes, and the rounds that keep each pair in step.
//
// This computer runs the pairs it set up: every FOLDER_SYNC_INTERVAL_MS, and at once when a pair is
// made or the person asks. Each round reads this computer's folder directly and the other
// machine's through the paired link (endpoint.ts), one round per pair at a time. Pairs other
// machines run into folders here are listed too, and Off ends them here (the accepted record goes,
// so that machine's next request is refused).
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type {
  DevCommand,
  DevOperation,
  Project,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { devOperationDecoders } from '../../../../../../packages/types/src/dev-runtime'
import {
  FOLDER_SYNC_INTERVAL_MS,
  isFolderSyncId,
  type FolderSyncIssue,
  type FolderSyncMode,
  type FolderSyncPair,
  type FolderSyncState,
} from '../../../../../../packages/types/src/folder-sync'
import type { PeerDevAnswer } from '../../../../../../packages/types/src/peer-dev-answer'
import type { PeerDevRequest } from '../../../../../../packages/types/src/peer-dev'
import type { ChannelAuthority } from '../channel/authority'
import { createPeerSyncEndpoint, FolderSyncLinkError } from './endpoint'
import type { FolderSyncPeerHost } from './peer-sync-host'
import { createFolderSyncRoot, FolderSyncError, type FolderSyncRoot } from './root'
import { runRound } from './round'
import {
  folderSyncDir,
  FolderSyncStoreError,
  type FolderSyncAcceptedStore,
  type FolderSyncPairStore,
  type StoredPair,
} from './store'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

/** A project's folder on this computer: its first repository binding. */
export function projectRootOf(projects: readonly Project[], projectId: string): string | undefined {
  const project = projects.find((item) => item.id === projectId)
  if (!project || project.lifecycle === 'archived') return undefined
  return project.repos?.[0]?.canonicalRoot
}

type Live = { state: FolderSyncState; running?: Promise<void>; again?: boolean }

export type FolderSyncRuntime = Readonly<{
  operations: readonly DevOperation[]
  /** Runs one round of every pair now (tests, and a machine coming back online). */
  syncAll(): Promise<void>
  stop(): void
}>

export function registerFolderSyncRuntime(input: {
  authority: Pick<ChannelAuthority, 'registerCommandProvider'>
  scope: Scope
  dataDir: string
  pairs: FolderSyncPairStore
  accepted: FolderSyncAcceptedStore
  peerHost: Pick<FolderSyncPeerHost, 'forget'>
  projects: () => readonly Project[]
  /** The machines this app controls directly, and the sealed request to one of them. */
  direct: Readonly<{
    list(): readonly Readonly<{ id: string; name: string; state: string }>[]
    peerDev(id: string, request: PeerDevRequest): Promise<PeerDevAnswer>
  }>
  /** What the person calls a machine, and this computer. */
  machineName: (machineId: string) => string | undefined
  thisName: () => string
  intervalMs?: number
  now?: () => Date
  log?: (line: string) => void
}): FolderSyncRuntime {
  const now = input.now ?? (() => new Date())
  const log = input.log ?? ((line: string) => console.info(`[folder-sync] ${line}`))
  const live = new Map<string, Live>()
  const roots = new Map<string, FolderSyncRoot>()
  let stopped = false
  const isStopped = () => stopped

  const requireScope = (command: DevCommand) => {
    if (!sameScope(command.scope, input.scope))
      throw devError('unauthorized', 'folder sync is not authorized for this scope')
  }
  const guarded = <T>(run: () => T): T => {
    try {
      return run()
    } catch (error) {
      if (error instanceof FolderSyncStoreError) throw devError('corrupt_state', error.message)
      throw error
    }
  }

  const machineLabel = (machineId: string) =>
    input.machineName(machineId) ??
    input.direct.list().find((machine) => machine.id === machineId)?.name ??
    'Another machine'

  const send = (machineId: string) => (request: PeerDevRequest) =>
    input.direct.peerDev(machineId, request)

  const localRoot = (pair: StoredPair): FolderSyncRoot | undefined => {
    const path = projectRootOf(input.projects(), pair.projectId)
    if (!path) return undefined
    let root = roots.get(pair.pairId)
    if (root && root.root !== path) {
      root.close()
      root = undefined
    }
    if (!root) {
      root = createFolderSyncRoot({
        root: path,
        stagingDir: join(folderSyncDir(input.dataDir), 'staging', pair.pairId),
      })
      roots.set(pair.pairId, root)
    }
    return root
  }

  /** Conflicts stay listed until the person removes the kept copy. */
  const keptConflicts = (pair: StoredPair, root: FolderSyncRoot): FolderSyncIssue[] =>
    pair.issues.filter(
      (issue) =>
        issue.kind === 'both_changed' &&
        issue.copy !== undefined &&
        existsSync(join(root.root, ...issue.copy.split('/')))
    )

  const round = async (pairId: string) => {
    const pair = input.pairs.get(pairId)
    if (!pair) return
    const state = live.get(pairId) ?? { state: 'waiting' as FolderSyncState }
    live.set(pairId, state)
    const root = localRoot(pair)
    if (!root) {
      state.state = 'failed'
      return
    }
    state.state = 'syncing'
    try {
      const result = await runRound({
        mode: pair.mode,
        local: root,
        remote: createPeerSyncEndpoint({ pairId, send: send(pair.machineId) }),
        // A base describes one folder: in another, a file it names is missing, not deleted.
        base:
          pair.path !== undefined && pair.path !== root.root
            ? { files: {} }
            : input.pairs.base(pairId),
        localName: input.thisName(),
        remoteName: machineLabel(pair.machineId),
        now,
      })
      // The pair may have been turned off while the round ran: nothing is written back then.
      const current = input.pairs.get(pairId)
      if (!current || current.remotePath !== pair.remotePath) return
      input.pairs.setBase(pairId, result.base)
      const earlier = keptConflicts(current, root).filter(
        (kept) => !result.issues.some((issue) => issue.copy === kept.copy)
      )
      const issues = [...earlier, ...result.issues].slice(0, 50)
      if (result.error !== undefined) {
        input.pairs.put({ ...current, path: root.root, issues })
        throw result.error
      }
      input.pairs.put({
        ...current,
        path: root.root,
        lastSyncedAt: now().toISOString(),
        issues,
      })
      state.state = issues.length > 0 ? 'needs_you' : 'synced'
      if (result.moved > 0) log(`pair ${pairId.slice(0, 8)} moved ${result.moved}`)
    } catch (error) {
      if (error instanceof FolderSyncLinkError) state.state = error.state
      else if (error instanceof FolderSyncError) state.state = 'failed'
      else {
        state.state = 'failed'
        log(`pair ${pairId.slice(0, 8)} failed: ${(error as Error)?.message ?? 'unknown'}`)
      }
    }
  }

  /** One round of a pair, never two at once; a request during a round runs one more after it. */
  const runPair = (pairId: string): Promise<void> => {
    const state = live.get(pairId) ?? { state: 'waiting' as FolderSyncState }
    live.set(pairId, state)
    if (state.running) {
      state.again = true
      return state.running
    }
    state.running = (async () => {
      try {
        for (let more = true; more; more = state.again && !isStopped()) {
          state.again = false
          await round(pairId)
        }
      } finally {
        state.running = undefined
      }
    })()
    return state.running
  }

  const view = (pair: StoredPair): FolderSyncPair => ({
    pairId: pair.pairId,
    role: 'this',
    mode: pair.mode,
    projectId: pair.projectId,
    path: projectRootOf(input.projects(), pair.projectId) ?? '',
    machineId: pair.machineId,
    machineName: machineLabel(pair.machineId).slice(0, 128),
    remoteProjectId: pair.remoteProjectId,
    ...(pair.remotePath ? { remotePath: pair.remotePath } : {}),
    state: live.get(pair.pairId)?.state ?? 'waiting',
    createdAt: pair.createdAt,
    ...(pair.lastSyncedAt ? { lastSyncedAt: pair.lastSyncedAt } : {}),
    issues: pair.issues,
  })

  const acceptedView = (): FolderSyncPair[] =>
    input.accepted.list().map((pair) => ({
      pairId: pair.pairId,
      role: 'peer',
      mode: pair.mode,
      projectId: pair.projectId,
      path: projectRootOf(input.projects(), pair.projectId) ?? '',
      machineId: pair.peerId,
      machineName: pair.peerLabel,
      state: 'synced',
      createdAt: pair.acceptedAt,
      ...(pair.lastSeenAt ? { lastSyncedAt: pair.lastSeenAt } : {}),
      issues: [],
    }))

  /** Ends a pair on the other machine; a machine that cannot be reached ends it when it next asks. */
  const closeThere = async (pair: StoredPair) => {
    try {
      await input.direct.peerDev(pair.machineId, {
        v: 1,
        operation: 'peer.sync.close',
        body: { pairId: pair.pairId },
      })
    } catch {
      // The pair is gone here: its next request there is never sent.
    }
  }

  /** Asks the other machine to accept a pair; answers the folder it named. */
  const openThere = async (pair: StoredPair): Promise<string | undefined> => {
    const answer = await input.direct.peerDev(pair.machineId, {
      v: 1,
      operation: 'peer.sync.open',
      body: { pairId: pair.pairId, projectId: pair.remoteProjectId, mode: pair.mode },
    })
    if (answer.kind === 'refused') {
      if (answer.reason === 'revoked' || answer.reason === 'no_grant' || answer.reason === 'view')
        throw devError('permission_denied', 'that machine does not let this computer sync there')
      if (answer.reason === 'outdated')
        throw devError('remote_unavailable', 'update ADEA on that machine to sync folders')
      throw devError('remote_unavailable', 'that machine cannot be reached right now', true)
    }
    const body = answer.body as { ok?: unknown; value?: { path?: unknown }; code?: unknown } | null
    if (answer.status === 200 && body?.ok === true)
      return typeof body.value?.path === 'string' ? body.value.path.slice(0, 4096) : undefined
    if (answer.status === 400 || answer.status === 404)
      throw devError('remote_unavailable', 'update ADEA on that machine to sync folders')
    if (body?.code === 'not_found')
      throw devError('not_found', 'that project has no folder on that machine')
    throw devError('remote_unavailable', 'that machine did not accept the folder', true)
  }

  const handlers: Partial<Record<DevOperation, (command: DevCommand) => Promise<unknown>>> = {
    'dev.sync.list': async (command) => {
      requireScope(command)
      devOperationDecoders['dev.sync.list'].request(command.body)
      return guarded(() => ({
        items: [...input.pairs.list().map(view), ...acceptedView()],
        observedAt: now().toISOString(),
      }))
    },
    'dev.sync.set': async (command) => {
      requireScope(command)
      // The decoder checked every key against the contract: strings of 1..64, a known mode.
      const body = devOperationDecoders['dev.sync.set'].request(command.body) as Readonly<{
        pairId?: string
        projectId?: string
        machineId?: string
        remoteProjectId?: string
        mode: FolderSyncMode
      }>
      const mode = body.mode
      if (body.pairId !== undefined) {
        const pairId = body.pairId
        const ours = guarded(() => input.pairs.get(pairId))
        if (ours) {
          if (mode === 'off') {
            guarded(() => input.pairs.remove(pairId))
            roots.get(pairId)?.close()
            roots.delete(pairId)
            const shown = { ...view(ours), state: 'stopped' as const }
            live.delete(pairId)
            await closeThere(ours)
            return shown
          }
          const changed: StoredPair = { ...ours, mode, issues: [] }
          const remotePath = await openThere(changed)
          const stored = guarded(() => {
            // Another folder there: nothing the base says is true of it.
            if (remotePath !== ours.remotePath) input.pairs.setBase(pairId, { files: {} })
            return input.pairs.put({ ...changed, ...(remotePath ? { remotePath } : {}) })
          })
          void runPair(pairId)
          return view(stored)
        }
        const theirs = guarded(() => input.accepted.find(pairId))
        if (!theirs) throw devError('not_found', 'no such folder pair')
        if (mode !== 'off')
          throw devError('invalid_state', 'only the machine that set this pair up can change it')
        const shown = acceptedView().find((pair) => pair.pairId === pairId)!
        guarded(() => input.accepted.remove(pairId))
        input.peerHost.forget(pairId)
        return { ...shown, state: 'stopped' as const }
      }
      if (mode === 'off') throw devError('invalid_state', 'choose Git or Files to sync a folder')
      const projectId = body.projectId
      const machineId = body.machineId
      const remoteProjectId = body.remoteProjectId
      if (!isFolderSyncId(projectId) || !isFolderSyncId(remoteProjectId) || !machineId)
        throw devError('invalid_state', 'choose a project here, a machine and a project there')
      if (!projectRootOf(input.projects(), projectId))
        throw devError('not_found', 'that project has no folder on this computer')
      const machine = input.direct.list().find((item) => item.id === machineId)
      if (!machine || machine.state === 'revoked') throw devError('not_found', 'no such machine')
      const existing = guarded(() => input.pairs.list()).find(
        (pair) =>
          pair.projectId === projectId &&
          pair.machineId === machineId &&
          pair.remoteProjectId === remoteProjectId
      )
      if (existing) throw devError('invalid_state', 'that folder already syncs with that machine')
      const pair: StoredPair = {
        pairId: randomUUID(),
        mode,
        projectId,
        machineId,
        remoteProjectId,
        createdAt: now().toISOString(),
        issues: [],
      }
      const remotePath = await openThere(pair)
      const stored = guarded(() =>
        input.pairs.put({ ...pair, ...(remotePath ? { remotePath } : {}) })
      )
      live.set(stored.pairId, { state: 'waiting' })
      void runPair(stored.pairId)
      return view(stored)
    },
    'dev.sync.now': async (command) => {
      requireScope(command)
      const body = devOperationDecoders['dev.sync.now'].request(command.body) as Readonly<{
        pairId: string
      }>
      const pair = guarded(() => input.pairs.get(body.pairId))
      if (!pair) throw devError('not_found', 'no such folder pair')
      await runPair(pair.pairId)
      const after = guarded(() => input.pairs.get(pair.pairId))
      return view(after ?? pair)
    },
  }

  for (const [operation, handler] of Object.entries(handlers))
    input.authority.registerCommandProvider(operation as DevOperation, handler)

  const syncAll = async () => {
    let pairs: readonly StoredPair[] = []
    try {
      pairs = input.pairs.list()
    } catch {
      return
    }
    await Promise.all(pairs.map((pair) => runPair(pair.pairId)))
  }
  const timer = setInterval(() => void syncAll(), input.intervalMs ?? FOLDER_SYNC_INTERVAL_MS)
  ;(timer as { unref?: () => void }).unref?.()

  return {
    operations: Object.keys(handlers) as DevOperation[],
    syncAll,
    stop() {
      stopped = true
      clearInterval(timer)
      for (const root of roots.values()) root.close()
      roots.clear()
    },
  }
}
