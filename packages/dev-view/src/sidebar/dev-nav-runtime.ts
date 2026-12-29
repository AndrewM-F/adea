/*
 * The Dev sidebar's runtime reads (ADR 0011): worktree records, harness runs
 * and batched diff counts. Each binds only the generated metadata of the one
 * operation it issues, so the eager Dev shell never carries the registry-wide
 * command map. Every read fails closed: a refusal, a transport error, or a
 * reply that does not have the expected shape yields `undefined`, never a
 * guessed empty list, so the sidebar keeps what it last observed.
 */
import type { Scope } from '@adea-ai/types/dev-runtime'
import {
  isFolderHostId,
  MACHINE_KINDS,
  sanitizeMachineLabel,
  type MachineKind,
} from '@adea-ai/types/machine-host'
import type { LeafStatus } from '@adea-ai/workspace-nav/model'
import {
  devOperationMetadataFor_dev_harness_runs,
  devOperationMetadataFor_dev_machine_list,
  devOperationMetadataFor_dev_machine_roots,
  devOperationMetadataFor_dev_peer_list,
  devOperationMetadataFor_dev_peer_projects,
  devOperationMetadataFor_dev_peer_sessions,
  devOperationMetadataFor_dev_project_folderList,
  devOperationMetadataFor_dev_terminal_list,
  devOperationMetadataFor_dev_worktree_diffSummary,
} from '@adea-ai/types/dev-runtime-operation-metadata'

import {
  buildDevCommandFromMetadata,
  type BoundDevOperationMetadata,
} from '../browser/command-core'
import { shownRunState } from '../resources/activity-model'
import type { DevRuntimeService } from '../platform'
import { readLiveWorktrees } from '../worktree-list'
import { machineStatusFor } from '../machines/machine-status'
import {
  DIFF_SUMMARY_BATCH_LIMIT,
  type DevNavLocation,
  type DevNavMachineConnection,
  type DevNavPeer,
  type DevNavPeerProject,
  type DevNavPeerSession,
  type DevNavProjectFolder,
  type DevNavRun,
  type DevNavTerminal,
  type DevNavWorktreeRecord,
} from './dev-nav-model'

/** Bounded paging: the sidebar never walks an unbounded list. */
const PAGE_LIMIT = 500
const MAX_PAGES = 4

type Execute = Pick<DevRuntimeService, 'execute'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readValue(
  runtime: Execute,
  metadata: BoundDevOperationMetadata,
  scope: Scope,
  body: Record<string, unknown>
): Promise<unknown> {
  try {
    const reply = await runtime.execute(buildDevCommandFromMetadata(metadata, { scope, body }))
    return reply.ok ? reply.value : undefined
  } catch {
    return undefined
  }
}

async function readPages(
  runtime: Execute,
  metadata: BoundDevOperationMetadata,
  scope: Scope,
  body: Record<string, unknown>
): Promise<unknown[] | undefined> {
  const items: unknown[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const value = await readValue(runtime, metadata, scope, {
      ...body,
      limit: PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (!isRecord(value) || !Array.isArray(value.items)) return page === 0 ? undefined : items
    items.push(...value.items)
    const next = typeof value.nextCursor === 'string' ? value.nextCursor : undefined
    if (!next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  return items
}

const worktreeKinds = new Set(['primary', 'managed', 'external'])

function worktreeRecord(value: unknown): DevNavWorktreeRecord | undefined {
  if (!isRecord(value)) return undefined
  const { id, projectId, kind } = value
  if (typeof id !== 'string' || typeof projectId !== 'string') return undefined
  if (typeof kind !== 'string' || !worktreeKinds.has(kind)) return undefined
  const text = (key: string) =>
    typeof value[key] === 'string' ? (value[key] as string) : undefined
  const integer = (key: string) =>
    Number.isSafeInteger(value[key]) ? (value[key] as number) : undefined
  const identity = value.rootIdentity
  const rootIdentity =
    isRecord(identity) && typeof identity.mtimeNs === 'string' && typeof identity.size === 'string'
      ? (identity as DevNavWorktreeRecord['rootIdentity'])
      : undefined
  const optional = {
    repoId: text('repoId'),
    branchRef: text('branchRef'),
    headRef: text('headRef'),
    title: text('title'),
    taskId: text('taskId'),
    canonicalRoot: text('canonicalRoot'),
    generation: integer('generation'),
    version: integer('version'),
    rootIdentity,
  }
  return {
    id,
    projectId,
    kind: kind as DevNavWorktreeRecord['kind'],
    archived: value.archived === true,
    // A folder deleted outside ADEA is listed this way until it is back.
    ...(value.lifecycle === 'recovery_required' ? { unusable: true as const } : {}),
    ...Object.fromEntries(Object.entries(optional).filter(([, entry]) => entry !== undefined)),
  }
}

/** Every live worktree record in the scope (`dev.worktree.list`), grouped later by project. */
export async function listDevWorktrees(
  runtime: Execute,
  scope: Scope
): Promise<DevNavWorktreeRecord[] | undefined> {
  let items: unknown[] | undefined
  try {
    items = await readLiveWorktrees(runtime, scope)
  } catch {
    return undefined
  }
  if (!items) return undefined
  return items.flatMap((item) => worktreeRecord(item) ?? [])
}

const runStates = new Set([
  'resolving',
  'starting',
  'working',
  'awaiting_input',
  'awaiting_approval',
  'completed',
  'failed',
  'cancelled',
  'disconnected',
  'unknown',
])

/** The scope's harness runs (`dev.harness.runs`): only what leaf status reads. */
export async function listDevHarnessRuns(
  runtime: Execute,
  scope: Scope
): Promise<DevNavRun[] | undefined> {
  const items = await readPages(runtime, devOperationMetadataFor_dev_harness_runs, scope, {})
  if (!items) return undefined
  return items.flatMap((item) =>
    isRecord(item) &&
    typeof item.runtimeSessionId === 'string' &&
    typeof item.state === 'string' &&
    runStates.has(item.state)
      ? [
          {
            runtimeSessionId: item.runtimeSessionId,
            state: shownRunState({ ...item, state: item.state as DevNavRun['state'] }),
            ...(typeof item.startedAt === 'string' ? { startedAt: item.startedAt } : {}),
            // What session sleep plans on (adea#394); the host rechecks each of them.
            ...(typeof item.id === 'string' ? { id: item.id } : {}),
            ...(typeof item.version === 'number' ? { version: item.version } : {}),
            ...(typeof item.terminalId === 'string' ? { terminalId: item.terminalId } : {}),
            ...(item.alongside === true ? { alongside: true as const } : {}),
            // The host names the run's harness on its profile (`Claude Code`): a session on a
            // structured lane is named for it, since its terminal runs a plain shell.
            ...(isRecord(item.agentProfile) &&
            typeof item.agentProfile.displayName === 'string' &&
            item.agentProfile.displayName.length > 0
              ? { harnessName: item.agentProfile.displayName }
              : {}),
            // The host's own rule (the one its sleep checks), never a guess from the run's fields.
            ...(item.reopensInTerminal === true ? { resumable: true } : {}),
            ...(Array.isArray(item.pendingApprovals) && item.pendingApprovals.length > 0
              ? { pendingApprovals: item.pendingApprovals.length }
              : {}),
            ...(item.pendingQuestion ? { pendingQuestion: true as const } : {}),
          },
        ]
      : []
  )
}

function terminalAgentStatus(value: unknown): DevNavTerminal['agentStatus'] {
  if (!isRecord(value) || typeof value.state !== 'string') return undefined
  const text = (key: string) =>
    typeof value[key] === 'string' && (value[key] as string).length > 0
      ? (value[key] as string)
      : undefined
  const kind = text('kind')
  const message = text('message')
  const app = text('app')
  return {
    state: value.state,
    ...(kind ? { kind } : {}),
    ...(message ? { message } : {}),
    ...(app ? { app } : {}),
  }
}

/**
 * The scope's live terminals and what their programs last reported (`dev.terminal.list`). Leaf
 * status and the project summary count a terminal agent working on its own, not only when a
 * harness run was launched for it. Undefined when terminals cannot be read, so a failed read
 * keeps what the sidebar last observed.
 */
export async function listDevTerminals(
  runtime: Execute,
  scope: Scope
): Promise<DevNavTerminal[] | undefined> {
  const items = await readPages(runtime, devOperationMetadataFor_dev_terminal_list, scope, {})
  if (!items) return undefined
  return items.flatMap((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.runtimeSessionId !== 'string' ||
      typeof item.state !== 'string'
    )
      return []
    const agentStatus = terminalAgentStatus(item.agentStatus)
    return [
      {
        id: item.id,
        runtimeSessionId: item.runtimeSessionId,
        state: item.state,
        ...(typeof item.worktreeId === 'string' ? { worktreeId: item.worktreeId } : {}),
        ...(agentStatus ? { agentStatus } : {}),
      },
    ]
  })
}

/**
 * Diff counts for at most one batch of worktrees (`dev.worktree.diffSummary`,
 * ≤50 ids). Callers pass only the rows on screen; an empty batch issues no call.
 */
export async function readDevDiffSummaries(
  runtime: Execute,
  scope: Scope,
  worktreeIds: readonly string[]
): Promise<Map<string, { added: number; removed: number }> | undefined> {
  const ids = [...new Set(worktreeIds)].slice(0, DIFF_SUMMARY_BATCH_LIMIT)
  if (ids.length === 0) return new Map()
  const value = await readValue(runtime, devOperationMetadataFor_dev_worktree_diffSummary, scope, {
    worktreeIds: ids,
  })
  if (!Array.isArray(value)) return undefined
  const diffs = new Map<string, { added: number; removed: number }>()
  for (const item of value) {
    if (
      isRecord(item) &&
      typeof item.worktreeId === 'string' &&
      Number.isSafeInteger(item.added) &&
      Number.isSafeInteger(item.removed)
    )
      diffs.set(item.worktreeId, { added: item.added as number, removed: item.removed as number })
  }
  return diffs
}

const machineConnections = new Set<string>([
  'connected',
  'connecting',
  'needs_login',
  'unreachable',
])

const blockedDetail: Readonly<Record<string, string>> = {
  permission: 'A program is waiting for your approval',
  question: 'A program is waiting for your answer',
  auth: 'A program is waiting for you to sign in',
}

/**
 * What the programs in a location's live terminals last reported (OSC 7501): blocked means it needs
 * the person, working means it is running. A terminal that never reported counts as nothing.
 */
function locationStatus(
  terminals: readonly Record<string, unknown>[]
): Readonly<{ status: LeafStatus; statusDetail?: string }> {
  let status: LeafStatus = 'idle'
  for (const terminal of terminals) {
    if (terminal.state !== 'running' || !isRecord(terminal.agentStatus)) continue
    if (terminal.agentStatus.state === 'blocked') {
      const kind = terminal.agentStatus.kind
      return {
        status: 'needs_you',
        statusDetail:
          (typeof kind === 'string' ? blockedDetail[kind] : undefined) ??
          'A program is waiting for you',
      }
    }
    if (terminal.agentStatus.state === 'working') status = 'running'
  }
  return { status }
}

/**
 * The SSH machines, the folders approved on them and what the programs running there reported
 * (`dev.machine.list`, `dev.machine.roots`, `dev.terminal.list`). Undefined when the machines
 * cannot be read at all, so a host without machine support shows none and a failed read keeps the
 * last list; roots and terminals that fail alone only drop their own detail.
 */
export async function listDevLocations(
  runtime: Execute,
  scope: Scope
): Promise<DevNavLocation[] | undefined> {
  const startedAt = Date.now()
  const machines = await readPages(runtime, devOperationMetadataFor_dev_machine_list, scope, {})
  if (!machines) return undefined
  // Every surface shows the machines' state from one place (machine-status.ts).
  machineStatusFor(scope).observe(machines.filter(isRecord), startedAt)
  // No machines, no folders on them: the roots and the scope's terminal list are not read (this
  // runs on every sidebar refresh, and most devices have no SSH machine).
  if (machines.length === 0) return []
  const [roots, terminals] = await Promise.all([
    readPages(runtime, devOperationMetadataFor_dev_machine_roots, scope, {}),
    readPages(runtime, devOperationMetadataFor_dev_terminal_list, scope, {}),
  ])
  const terminalRecords = (terminals ?? []).filter(isRecord)
  return machines.flatMap((machine) => {
    if (
      !isRecord(machine) ||
      typeof machine.name !== 'string' ||
      typeof machine.state !== 'string' ||
      !machineConnections.has(machine.state)
    )
      return []
    const name = machine.name
    const nickname = sanitizeMachineLabel(machine.nickname)
    return [
      {
        machine: name,
        connection: machine.state as DevNavMachineConnection,
        ...(nickname ? { nickname } : {}),
        ...(typeof machine.kind === 'string' &&
        (MACHINE_KINDS as readonly string[]).includes(machine.kind)
          ? { kind: machine.kind as MachineKind }
          : {}),
        ...(typeof machine.hostname === 'string' && machine.hostname.length > 0
          ? { hostname: machine.hostname }
          : {}),
        roots: (roots ?? []).flatMap((root) =>
          isRecord(root) &&
          root.machine === name &&
          typeof root.id === 'string' &&
          typeof root.label === 'string' &&
          typeof root.path === 'string' &&
          typeof root.runtimeSessionId === 'string'
            ? [
                {
                  id: root.id,
                  label: root.label,
                  path: root.path,
                  runtimeSessionId: root.runtimeSessionId,
                  ...(root.needsApproval === true ? { needsApproval: true as const } : {}),
                  ...locationStatus(
                    terminalRecords.filter((terminal) => terminal.worktreeId === root.id)
                  ),
                },
              ]
            : []
        ),
      },
    ]
  })
}

/** The SSH machines alone (`dev.machine.list`), for the short machine-status poll. */
export async function readDevMachineStates(
  runtime: Execute,
  scope: Scope
): Promise<Record<string, unknown>[] | undefined> {
  const machines = await readPages(runtime, devOperationMetadataFor_dev_machine_list, scope, {})
  return machines?.filter(isRecord)
}

/**
 * The locations with each machine's connection as the shared status holds it (machine-status.ts),
 * so the sidebar, a folder's pane and Settings never disagree about a machine.
 */
export function withMachineStatus(
  locations: readonly DevNavLocation[],
  connectionOf: (machine: string) => DevNavMachineConnection | undefined
): DevNavLocation[] {
  return locations.map((location) => {
    const connection = connectionOf(location.machine)
    return connection === undefined || connection === location.connection
      ? location
      : { ...location, connection }
  })
}

/**
 * Every project's folders in the scope (`dev.project.folderList`, adea#316). Undefined when they
 * cannot be read, so a host without folder support lists none and a failed read keeps the last.
 */
export async function listDevProjectFolders(
  runtime: Execute,
  scope: Scope
): Promise<DevNavProjectFolder[] | undefined> {
  const value = await readValue(runtime, devOperationMetadataFor_dev_project_folderList, scope, {})
  if (!isRecord(value) || !Array.isArray(value.items)) return undefined
  return value.items.flatMap((item): DevNavProjectFolder[] => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      typeof item.projectId !== 'string' ||
      typeof item.path !== 'string' ||
      !isFolderHostId(item.hostId)
    )
      return []
    const text = (key: string) =>
      typeof item[key] === 'string' && (item[key] as string).length > 0
        ? { [key]: item[key] as string }
        : {}
    return [
      {
        id: item.id,
        projectId: item.projectId,
        hostId: item.hostId,
        path: item.path,
        ...text('label'),
        ...text('repoIdentity'),
        ...text('repoId'),
        ...text('rootId'),
        ...text('instanceId'),
      },
    ]
  })
}

/** The most controlled machines whose projects one refresh reads. */
const PEER_READ_LIMIT = 8
const PEER_SESSION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'ready',
  'active',
  'disconnected',
  'completed',
  'failed',
  'cancelled',
])
const directStates: ReadonlySet<string> = new Set(['paired', 'reachable', 'unreachable', 'revoked'])

function isScope(value: unknown): value is Scope {
  return (
    isRecord(value) &&
    typeof value.accountId === 'string' &&
    typeof value.workspaceId === 'string' &&
    typeof value.runtimeNodeId === 'string'
  )
}

/** A project's name from its first folder, as the machine knows it; its short id otherwise. */
function peerProjectName(project: Record<string, unknown>, id: string): string {
  const repos = Array.isArray(project.repos) ? project.repos : []
  const root = isRecord(repos[0]) ? repos[0].canonicalRoot : undefined
  const base =
    typeof root === 'string'
      ? root
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .at(-1)
      : undefined
  return base && base.length > 0 ? base.slice(0, 80) : id.split('-')[0] || id
}

function peerSession(value: unknown): DevNavPeerSession | undefined {
  if (!isRecord(value) || value.archived === true) return undefined
  const { id, repoId, worktreeId, lifecycle, generation, executionMode } = value
  if (
    typeof id !== 'string' ||
    typeof repoId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof lifecycle !== 'string' ||
    !PEER_SESSION_STATES.has(lifecycle) ||
    typeof generation !== 'number'
  )
    return undefined
  return {
    id,
    title:
      typeof value.displayName === 'string' && value.displayName.trim() !== ''
        ? value.displayName.slice(0, 120)
        : `Session ${id.slice(0, 8)}`,
    repoId,
    worktreeId,
    ...(executionMode === 'local' || executionMode === 'worktree' || executionMode === 'sandbox'
      ? { executionMode }
      : {}),
    ...(typeof value.terminalId === 'string' ? { terminalId: value.terminalId } : {}),
    state: lifecycle as DevNavPeerSession['state'],
    generation,
  }
}

/**
 * Machines this computer controls through a direct pairing or the person's account that let it in
 * now (adea#315), then the account machines still waiting for their person to answer. Each live
 * one comes with its projects and live sessions as the machine reports them. Undefined when the list
 * cannot be read; a machine whose projects or sessions cannot be read keeps the ones `last` has for
 * it (a moment without network must not close the session open on it), or is listed with none.
 */
export async function listDevPeers(
  runtime: Execute,
  scope: Scope,
  last: () => readonly DevNavPeer[] = () => []
): Promise<DevNavPeer[] | undefined> {
  const listed = await readValue(runtime, devOperationMetadataFor_dev_peer_list, scope, {})
  if (!isRecord(listed) || !Array.isArray(listed.items)) return undefined
  // Account machines waiting for their person to allow this computer: a row each, no reads.
  const waiting: DevNavPeer[] = listed.items
    .filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) &&
        item.grant === 'pending' &&
        typeof item.machineId === 'string' &&
        typeof item.name === 'string' &&
        typeof item.state === 'string' &&
        directStates.has(item.state)
    )
    .slice(0, PEER_READ_LIMIT)
    .map((machine) => {
      const nickname = sanitizeMachineLabel(machine.nickname)
      return {
        waiting: 'approval' as const,
        machineId: machine.machineId as string,
        name: machine.name as string,
        ...(nickname ? { nickname } : {}),
        state: machine.state as DevNavPeer['state'],
        projects: [] as const,
      }
    })
  const live = listed.items
    .filter(
      (item): item is Record<string, unknown> =>
        isRecord(item) &&
        item.grant === 'live' &&
        typeof item.machineId === 'string' &&
        typeof item.name === 'string' &&
        typeof item.state === 'string' &&
        directStates.has(item.state) &&
        (item.access === 'full' || item.access === 'view') &&
        isScope(item.scope)
    )
    .slice(0, PEER_READ_LIMIT)
  const reachable = await Promise.all(
    live.map(async (machine): Promise<DevNavPeer> => {
      const machineId = machine.machineId as string
      const [projects, sessions] = await Promise.all([
        readPages(runtime, devOperationMetadataFor_dev_peer_projects, scope, { machineId }),
        // Every page: the machine lists its archived sessions too, in no useful order.
        readPages(runtime, devOperationMetadataFor_dev_peer_sessions, scope, { machineId }),
      ])
      const sessionItems = sessions ?? []
      const read: DevNavPeerProject[] = (projects ?? []).flatMap((project) => {
        if (!isRecord(project) || typeof project.id !== 'string') return []
        if (project.lifecycle === 'archived') return []
        const id = project.id
        return [
          {
            id,
            name: peerProjectName(project, id),
            sessions: sessionItems.flatMap((item) => {
              if (!isRecord(item) || item.projectId !== id) return []
              const session = peerSession(item)
              return session ? [session] : []
            }),
          },
        ]
      })
      const known =
        projects && sessions ? undefined : last().find((peer) => peer.machineId === machineId)
      const nickname = sanitizeMachineLabel(machine.nickname)
      return {
        machineId,
        name: machine.name as string,
        ...(nickname ? { nickname } : {}),
        ...(typeof machine.kind === 'string' &&
        (MACHINE_KINDS as readonly string[]).includes(machine.kind)
          ? { kind: machine.kind as MachineKind }
          : {}),
        state: machine.state as DevNavPeer['state'],
        access: machine.access as 'full' | 'view',
        ...(machine.via === 'direct' || machine.via === 'account' ? { via: machine.via } : {}),
        scope: machine.scope as Scope,
        ...(machine.worktreeSessions === true ? { worktreeSessions: true } : {}),
        ...(machine.sandboxSessions === true ? { sandboxSessions: true } : {}),
        projects: known && !known.waiting ? known.projects : read,
      }
    })
  )
  return [...reachable, ...waiting]
}
