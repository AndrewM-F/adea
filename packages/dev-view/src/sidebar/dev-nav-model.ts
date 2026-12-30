/*
 * The Dev projection into the shared Workspace › Project › Leaf tree
 * (ADR 0011). Pure data: no Solid, no DOM, no fetching. The Dev sidebar
 * feeds it what the cloud and the desktop runtime already report and renders
 * the result with the shared `WorkspaceNav`.
 *
 * - Projects come from the cloud project list (names and order). Each is
 *   joined by project id with its local repository binding from the register
 *   projection. A cloud project with no binding is a `none` source project; a
 *   binding with no cloud row is hidden and reported in `hiddenBindingIds`.
 *   Without a cloud list (fixtures, harnesses) the bindings render in
 *   projection order with their host-supplied names.
 * - A project's source is the projection's `source` (`local_repo`,
 *   `remote_only`, `none`); a remote-only project (managed bare clone) shows
 *   the cloud icon and never a checkout row.
 * - Leaves come from the worktree records (`dev.worktree.list`): the
 *   `primary` record is the checkout leaf labelled with the branch it has
 *   checked out; `managed` and `external` records are worktree leaves. A
 *   session bound to a worktree the list did not report still gets a leaf, so
 *   a failed or refused list never hides a live session.
 * - Leaf status is observed on the harness runs and live terminal agent reports of the
 *   leaf's sessions (`leafActivity`); a session with several working terminals carries
 *   `runningCount`, and an idle leaf linked to a cloud task in review is `in_review`.
 *   Diff counts come from `dev.worktree.diffSummary`.
 * - With the Worktrees switch OFF (GitButler mode, `sourceControl.worktrees: false`) every session
 *   of a local repository runs in its main checkout: the project lists one row per live session
 *   with its GitButler branch as a second line, and the checkout's actions sit on the project row. Worktree
 *   rows are not listed. With the switch ON (or unknown) the worktree projection is unchanged.
 * - The tree holds the selected workspace alone: the sidebar never lists the
 *   member's other workspaces or their counts (the top bar's switcher does).
 */
import { displayBranch } from '../branch-name'
import type { TaskLifecycleState, WorkspaceAccent, WorkspaceLogo } from '@adea-ai/types'
import type { GitButlerSessionBranch, HarnessRun, WorktreeKind } from '@adea-ai/types/dev-runtime'
import type { DirectMachineState, Scope } from '@adea-ai/types/dev-runtime'
import {
  directFolderHostId,
  sshFolderHostId,
  type FolderHostId,
  type MachineKind,
} from '@adea-ai/types/machine-host'
import type { ExecutionMode, SessionAccess } from '@adea-ai/types/execution-mode'
import { projectFolderAlsoOn, type ProjectFolder } from '@adea-ai/types/project-folders'
import {
  sortProjectLeaves,
  type LeafStatus,
  type NavHost,
  type NavLeaf,
  type NavProject,
  type NavTree,
  type NavWorkspace,
} from '@adea-ai/workspace-nav/model'

import {
  devProjectDisplayName,
  type DevProjectNames,
  type DevProjectSource,
  type DevWorkspaceProjection,
} from '../platform'
import {
  directMachineReach,
  machineReach,
  navHostOf,
  resolveHostDisplay,
} from '../machines/host-display'
import { leafActivityDetail, type LeafNeed, type LeafTerminal } from '../resources/leaf-activity'
import type { DevSessionBadgeState } from './badges'
import {
  instanceRow,
  navProjectInstances,
  type DevNavInstanceHost,
  type DevNavInstanceRow,
} from './project-instances'

/** The most worktree ids one `dev.worktree.diffSummary` call may name. */
export const DIFF_SUMMARY_BATCH_LIMIT = 50

export type DevNavWorkspaceInput = Readonly<{
  id: string
  name: string
  logo: WorkspaceLogo
  accent: WorkspaceAccent | null
  sortOrder: number
}>

/** The cloud project facts the Dev sidebar shows: identity, name and order. */
export type DevNavCloudProject = Readonly<{
  id: string
  name: string
  sortOrder: number
  iconKey?: string
  accent?: WorkspaceAccent | null
  sourceKind?: 'none' | 'repository'
}>

/** The `Worktree` fields the sidebar reads; fixtures supply the same shape. */
export type DevNavWorktreeRecord = Readonly<{
  id: string
  projectId: string
  kind: WorktreeKind
  repoId?: string
  branchRef?: string
  headRef?: string
  title?: string
  taskId?: string
  archived?: boolean
  /** Its folder is gone, or it is waiting to be recovered: nothing can start in it. */
  unusable?: true
  generation?: number
  version?: number
  canonicalRoot?: string
  rootIdentity?: Readonly<{ device?: string; inode?: string; mtimeNs: string; size: string }>
}>

type DevNavSession = Readonly<{
  id: string
  title: string
  worktreeId?: string
  terminalId?: string
  state:
    | 'preparing'
    | 'ready'
    | 'active'
    | 'disconnected'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'archived'
  generation?: number
  /** See `DevWorkspaceProjection`'s session `hasActivity`. */
  hasActivity?: boolean
  /** See `DevWorkspaceProjection`'s session `executionMode`. */
  executionMode?: ExecutionMode
  /** See `DevWorkspaceProjection`'s session `access`. */
  access?: SessionAccess
  /** Fixture-only presentation state; production reads harness runs instead. */
  badges?: DevSessionBadgeState
  /** The session is asleep (`RuntimeSession.sleep`, adea#394). */
  sleep?: Readonly<{
    reason: 'idle' | 'manual'
    sleptAt: string
    wakeFailure?: Readonly<{ code: string; message: string }>
  }>
}>

/** One local repository binding (or fixture project) with its sessions. */
export type DevNavBinding = Readonly<{
  id: string
  name: string
  repository: string
  /** The binding's default base ref, or empty when none is set. */
  branch: string
  version?: number
  repoIds?: readonly string[]
  /**
   * The projection's code source for this binding (`local_repo`,
   * `remote_only` for a managed bare clone with worktrees only, or `none`).
   * Absent only for fixtures, which are local checkouts.
   */
  source?: DevProjectSource
  /** The project's execution mode override; absent uses the machine default (adea#325). */
  executionMode?: ExecutionMode
  sessions: readonly DevNavSession[]
  /** Fixture worktree records; production lists them from the runtime. */
  worktrees?: readonly DevNavWorktreeRecord[]
}>

/** A run as leaf status reads it; `startedAt` orders a session's runs when the host gives it. */
export type DevNavRun = Pick<HarnessRun, 'runtimeSessionId' | 'state'> &
  Partial<Pick<HarnessRun, 'startedAt' | 'id' | 'version' | 'terminalId' | 'alongside'>> &
  Readonly<{
    /** The harness recorded its own conversation id, so a sleeping session can reopen it. */
    resumable?: boolean
    /** How many permission requests the run holds open. */
    pendingApprovals?: number
    /** The run holds a question of its own open, waiting for the person's answer. */
    pendingQuestion?: true
    /** The harness the run is in, as the host names it (`Claude Code`, `Pi`). */
    harnessName?: string
  }>

/** A live terminal and what its program last reported (`dev.terminal.list`). */
export type DevNavTerminal = LeafTerminal & Readonly<{ worktreeId?: string }>

export type DevNavMachineConnection = 'connected' | 'connecting' | 'needs_login' | 'unreachable'

/** A folder a person approved on a machine; the leaf stands for it like a worktree does locally. */
type DevNavLocationRoot = Readonly<{
  id: string
  label: string
  path: string
  /** The location session its terminals belong to. */
  runtimeSessionId: string
  /** Its machine was removed since: it is not offered until it is allowed again. */
  needsApproval?: true
  /** From what the programs in its terminals reported, never from their output. */
  status: LeafStatus
  /** What a blocked program asks for, said on hover. */
  statusDetail?: string
}>

/** An SSH machine and the approved folders on it. */
export type DevNavLocation = Readonly<{
  machine: string
  connection: DevNavMachineConnection
  roots: readonly DevNavLocationRoot[]
  /** The person's name for the machine; the machine name when absent. */
  nickname?: string
  kind?: MachineKind
  /** What the machine calls itself. */
  hostname?: string
}>

/** What selecting a location leaf opens. */
export type DevNavLocationTarget = Readonly<{
  leafId: string
  machine: string
  connection: DevNavMachineConnection
  root: DevNavLocationRoot
  /** The machine as the person named it (its nickname, else its name). */
  machineTitle: string
  /** The project the folder belongs to, when it is one of a project's folders (adea#316). */
  project?: Readonly<{ id: string; name: string; folderId: string }>
}>

/** A session on a machine this computer controls directly (adea#315). */
export type DevNavPeerSession = Readonly<{
  id: string
  title: string
  repoId: string
  worktreeId: string
  executionMode?: 'local' | 'worktree' | 'sandbox'
  terminalId?: string
  state: 'preparing' | 'ready' | 'active' | 'disconnected' | 'completed' | 'failed' | 'cancelled'
  generation: number
}>

/** One of that machine's projects, with its live sessions. */
export type DevNavPeerProject = Readonly<{
  id: string
  name: string
  sessions: readonly DevNavPeerSession[]
}>

/** A machine this computer controls through a direct pairing, as its own runtime reported it. */
export type DevNavPeer =
  | Readonly<{
      machineId: string
      name: string
      nickname?: string
      kind?: MachineKind
      state: DirectMachineState
      access: 'full' | 'view'
      via?: 'direct' | 'account'
      /** The machine's own Dev scope: every command for its records carries it. */
      scope: Scope
      worktreeSessions?: true
      sandboxSessions?: true
      projects: readonly DevNavPeerProject[]
      waiting?: undefined
    }>
  | Readonly<{
      /**
       * One of the person's account machines that asked its person whether this computer may
       * control it (adea#315): listed with no projects until they answer.
       */
      waiting: 'approval'
      machineId: string
      name: string
      nickname?: string
      kind?: MachineKind
      state: DirectMachineState
      projects: readonly []
    }>

/** What selecting a session on such a machine opens. */
export type DevNavPeerTarget = Readonly<{
  leafId: string
  machineId: string
  /** The machine as the person named it. */
  machineTitle: string
  scope: Scope
  access: 'full' | 'view'
  projectId: string
  projectName: string
  session: DevNavPeerSession
}>

/** A project row on such a machine: New session there starts on the machine. */
export type DevNavPeerProjectTarget = Readonly<{
  machineId: string
  machineTitle: string
  scope: Scope
  access: 'full' | 'view'
  worktreeSessions?: true
  sandboxSessions?: true
  project: Pick<DevNavPeerProject, 'id' | 'name'>
}>

/** The nav project id of one machine's project; distinct from cloud ids and SSH machine rows. */
export function peerProjectId(machineId: string, projectId?: string): string {
  return projectId === undefined ? `peer:${machineId}` : `peer:${machineId}:${projectId}`
}

/** The leaf id of a session on a machine. */
export function peerSessionLeafId(machineId: string, sessionId: string): string {
  return `peer-session:${machineId}:${sessionId}`
}

const PEER_SESSION_STATUS: Readonly<Record<DevNavPeerSession['state'], LeafStatus>> = {
  preparing: 'running',
  ready: 'idle',
  active: 'running',
  disconnected: 'idle',
  completed: 'idle',
  failed: 'needs_you',
  cancelled: 'idle',
}

/** One of a project's folders, as `dev.project.folderList` reports it. */
export type DevNavProjectFolder = Pick<
  ProjectFolder,
  | 'id'
  | 'projectId'
  | 'hostId'
  | 'path'
  | 'label'
  | 'repoIdentity'
  | 'repoId'
  | 'rootId'
  | 'instanceId'
>

/**
 * The leaf a row opens when the row itself is selected and every leaf on it is a folder on a
 * machine (a project whose folders are all there, or the machine's own row): the one it last
 * opened, else its first. Undefined for any other row, which keeps selecting its project
 * (adea#341: a remote-only row selected its project id, which recovered as a missing project).
 */
export function machineFolderLeaf<L extends Readonly<{ id: string }>>(
  row: Readonly<{ leaves: readonly L[] }>,
  locationTargets: ReadonlyMap<string, unknown>,
  lastOpenedId?: string
): L | undefined {
  if (row.leaves.length === 0 || !row.leaves.every((leaf) => locationTargets.has(leaf.id)))
    return undefined
  return row.leaves.find((leaf) => leaf.id === lastOpenedId) ?? row.leaves[0]
}

/** The project id a machine's row carries; machine names cannot collide with cloud project ids. */
export function machineProjectId(machine: string): string {
  return `machine:${machine}`
}

export type DevNavInput = Readonly<{
  activeWorkspaceId: string
  /** The workspaces the host knows; only the active one is projected. */
  workspaces: readonly DevNavWorkspaceInput[]
  /** The active workspace's name when the list does not carry it. */
  activeWorkspaceName?: string
  /** The cloud project list; undefined renders the bindings unjoined. */
  cloudProjects?: readonly DevNavCloudProject[]
  bindings: readonly DevNavBinding[]
  worktrees: readonly DevNavWorktreeRecord[]
  runs: readonly DevNavRun[]
  /** Live terminals and their reported agent state, when the host supplied them. */
  terminals?: readonly DevNavTerminal[]
  diffs?: ReadonlyMap<string, Readonly<{ added: number; removed: number }>>
  /** Cloud task lifecycle by task id, for linked worktrees in review. */
  taskStates?: ReadonlyMap<string, TaskLifecycleState>
  /** SSH machines and their approved folders: listed like projects and their worktrees. */
  locations?: readonly DevNavLocation[]
  /**
   * Each project's folders on this computer and on machines (adea#316). A machine's folder that a
   * project has is listed under that project, not under its machine row.
   */
  projectFolders?: readonly DevNavProjectFolder[]
  /** Machines this computer controls directly, with their projects and sessions (adea#315). */
  peers?: readonly DevNavPeer[]
  /**
   * This computer's host mark. Every local row carries it once another machine is listed (a
   * `locations` entry): with one machine there is nothing to tell apart, so no row shows one.
   */
  localHost?: NavHost
  /** This computer's OS as it reports it (`darwin`, `win32`, `linux`), for its automatic icon. */
  localOs?: string
  /**
   * The runtime's source-control mode. Absent, or `worktrees: true`, lists worktrees as today;
   * `worktrees: false` (GitButler) lists the main checkout and its sessions.
   */
  sourceControl?: DevNavSourceControl
}>

type DevNavSourceControl = Readonly<{
  /** The effective Worktrees switch. */
  worktrees: boolean
  /** The GitButler branch the runtime created for each live session. */
  sessionBranches: readonly GitButlerSessionBranch[]
  /**
   * Worktrees whose session tab was closed with the worktree kept. With Worktrees OFF a worktree
   * has no row of its own, so each of these is listed while no live session works in it.
   */
  keptWorktrees?: readonly string[]
  /**
   * Sessions whose tab is being closed now. One that works in a kept worktree is gone already:
   * the worktree's row (and tab) takes its place at once, not after the host archives it, so the
   * tab is never missing in between.
   */
  closingSessions?: readonly string[]
}>

const SESSION_LEAF_PREFIX = 'session:'

/** The leaf id of a session row (Worktrees OFF): distinct from every worktree id. */
/**
 * The worktree list with each worktree whose tab is being closed with the worktree kept listed as
 * it was: the host archives a Worktree session's own worktree with the session and lists it again
 * only once the close restores it, and a read in between (the poll, the session's archive) would
 * take its tab away until then.
 */
export function withWorktreesKept(
  records: readonly DevNavWorktreeRecord[],
  keeping: ReadonlyMap<string, DevNavWorktreeRecord>
): readonly DevNavWorktreeRecord[] {
  if (keeping.size === 0) return records
  const listedAgain = (record: DevNavWorktreeRecord): DevNavWorktreeRecord => {
    if (!record.archived) return record
    const { archived: _archived, ...listed } = record
    return listed
  }
  const seen = new Set<string>()
  const next = records.map((record) => {
    if (!keeping.has(record.id)) return record
    seen.add(record.id)
    return listedAgain(record)
  })
  for (const [id, record] of keeping) if (!seen.has(id)) next.push(listedAgain(record))
  return next
}

export function sessionLeafId(sessionId: string): string {
  return `${SESSION_LEAF_PREFIX}${sessionId}`
}

/** Whether a leaf is a session row of the Worktrees-OFF projection. */
export function isSessionLeafId(leafId: string): boolean {
  return leafId.startsWith(SESSION_LEAF_PREFIX)
}

/** What selecting a leaf opens: its worktree and the live sessions bound to it. */
export type DevNavLeafTarget = Readonly<{
  leafId: string
  projectId: string
  worktree?: DevNavWorktreeRecord
  /** Non-archived sessions on the leaf's worktree, in projection order. */
  sessions: readonly DevNavSession[]
}>

type DevNavProjectEntry = Readonly<{
  cloud?: DevNavCloudProject
  binding?: DevNavBinding
}>

export type DevNavSource = Readonly<{
  tree: NavTree
  targets: ReadonlyMap<string, DevNavLeafTarget>
  projects: ReadonlyMap<string, DevNavProjectEntry>
  /** Bindings with no cloud project row: hidden from the tree. */
  hiddenBindingIds: readonly string[]
  /** Location leaves (approved folders on machines) by leaf id. */
  locationTargets: ReadonlyMap<string, DevNavLocationTarget>
  /** Each machine row's host, by its project id (`machineProjectId`, `peerProjectId`). */
  machineHosts: ReadonlyMap<string, NavHost>
  /** Sessions on directly controlled machines, by leaf id. */
  peerTargets: ReadonlyMap<string, DevNavPeerTarget>
  /** Project rows on directly controlled machines, by nav project id. */
  peerProjects: ReadonlyMap<string, DevNavPeerProjectTarget>
  /**
   * Each project row's machine and folder (adea#326), by nav project id: the main folder's row is
   * the project's own, every other folder's is `instance:<folder id>`.
   */
  instanceRows: ReadonlyMap<string, DevNavInstanceRow>
}>

// The register carries no timestamps for worktrees, so list order stands in
// for recency: a later record sorts first among a project's worktrees.
const EPOCH = Date.UTC(2000, 0, 1)
function orderTimestamp(index: number): string {
  return new Date(EPOCH + index * 1000).toISOString()
}

const fixtureRunState: Readonly<
  Record<NonNullable<DevSessionBadgeState['harness']>, HarnessRun['state'] | undefined>
> = {
  working: 'working',
  awaiting_input: 'awaiting_input',
  awaiting_approval: 'awaiting_approval',
  idle: undefined,
}

/** Fixture sessions describe their harness through badges; read them as runs. */
export function fixtureRuns(bindings: readonly DevNavBinding[]): DevNavRun[] {
  const runs: DevNavRun[] = []
  for (const binding of bindings)
    for (const session of binding.sessions) {
      const state = session.badges?.harness ? fixtureRunState[session.badges.harness] : undefined
      if (state) runs.push({ runtimeSessionId: session.id, state })
    }
  return runs
}

/** Shared empty results: leaf lookups return them for sessions with no rows. */
const NO_RUNS: readonly DevNavRun[] = []
const NO_TERMINALS: readonly DevNavTerminal[] = []
const NO_PROJECT_FOLDERS: readonly DevNavProjectFolder[] = []

/**
 * The runs of each session, grouped once per run list. A leaf reads only its
 * own sessions' runs: scanning every run for every leaf cost leaves × runs per
 * rebuild (343 ms at 2,000 worktrees and 4,000 runs).
 */
const runsBySessionCache = new WeakMap<readonly DevNavRun[], ReadonlyMap<string, DevNavRun[]>>()

function runsBySession(runs: readonly DevNavRun[]): ReadonlyMap<string, DevNavRun[]> {
  const known = runsBySessionCache.get(runs)
  if (known) return known
  const grouped = new Map<string, DevNavRun[]>()
  for (const run of runs) {
    const list = grouped.get(run.runtimeSessionId)
    if (list) list.push(run)
    else grouped.set(run.runtimeSessionId, [run])
  }
  runsBySessionCache.set(runs, grouped)
  return grouped
}

/**
 * Live terminals grouped once per terminal list. Leaf activity only reads the
 * terminals of the leaf's own sessions, so filtering the whole list per leaf
 * was leaves × terminals per rebuild (1,000,000 operand reads at 500 leaves
 * and 2,000 terminals before this index).
 */
const terminalsBySessionCache = new WeakMap<
  readonly DevNavTerminal[],
  ReadonlyMap<string, DevNavTerminal[]>
>()

function terminalsBySession(
  terminals: readonly DevNavTerminal[]
): ReadonlyMap<string, DevNavTerminal[]> {
  const known = terminalsBySessionCache.get(terminals)
  if (known) return known
  const grouped = new Map<string, DevNavTerminal[]>()
  for (const terminal of terminals) {
    const list = grouped.get(terminal.runtimeSessionId)
    if (list) list.push(terminal)
    else grouped.set(terminal.runtimeSessionId, [terminal])
  }
  terminalsBySessionCache.set(terminals, grouped)
  return grouped
}

/** What a leaf that needs the person says on hover: what it waits for. */
export const leafNeedDetail: Readonly<Record<LeafNeed, string>> = {
  reply: 'The agent is waiting for your reply',
  approval: 'The agent is waiting for your approval',
}

function leafStatus(
  runs: readonly DevNavRun[],
  sessions: readonly DevNavSession[],
  taskId: string | undefined,
  taskStates: DevNavInput['taskStates'],
  terminals: readonly DevNavTerminal[] = NO_TERMINALS
): Pick<NavLeaf, 'status' | 'statusDetail' | 'runningCount'> {
  const grouped = runsBySession(runs)
  const ownRuns = sessions.flatMap((session) => grouped.get(session.id) ?? NO_RUNS)
  const groupedTerminals = terminalsBySession(terminals)
  // Leaf activity treats terminals as set members (a terminal belongs to one session);
  // per-session lists keep every leaf's own terminals without scanning the full list.
  const ownTerminals = sessions.flatMap(
    (session) => groupedTerminals.get(session.id) ?? NO_TERMINALS
  )
  const { activity, need, running } = leafActivityDetail(ownRuns, sessions, ownTerminals)
  const count = running > 1 ? { runningCount: running } : {}
  if (activity !== 'idle')
    return {
      status: activity,
      ...(need ? { statusDetail: leafNeedDetail[need] } : {}),
      ...count,
    }
  if (taskId && taskStates?.get(taskId) === 'in_review') return { status: 'in_review' }
  // Every session of the row is asleep: opening it wakes its agent (adea#394).
  if (sessions.length > 0 && sessions.every((session) => session.sleep !== undefined))
    return { status: 'sleeping' }
  return { status: 'idle' }
}

/** The local host mark a row carries: only once another machine is listed. */
function localHostOf(input: DevNavInput): { host?: NavHost } {
  return input.localHost && (input.locations?.length ?? 0) > 0 ? { host: input.localHost } : {}
}

/** How each row of a project names the machine its folder is on. */
type FolderHosts = Readonly<{
  /** A local row's host mark, naming the other machines that hold the same repository. */
  local(projectId: string, repoId: string | undefined): { host?: NavHost }
}>

/** A host mark whose hover also names the other machines with the same repository. */
function withAlsoOn(host: NavHost, others: readonly string[]): NavHost {
  return others.length === 0
    ? host
    : { ...host, label: `${host.label} · Also on ${others.join(', ')}` }
}

/**
 * The names of the hosts that hold the same repository as `folder`, in folder order.
 * `folders` is already the project's folders: passing the workspace's full folder list
 * scanned every folder for every leaf that carries a host mark (75,000 operand reads at
 * 150 folders and 500 leaves).
 */
function alsoOnNames(
  folders: readonly DevNavProjectFolder[],
  folder: DevNavProjectFolder,
  hostTitles: ReadonlyMap<FolderHostId, string>
): string[] {
  return projectFolderAlsoOn(folders, folder).flatMap((hostId) => {
    const title = hostId === 'local' ? 'this computer' : hostTitles.get(hostId)
    return title ? [title] : []
  })
}

/** Project folders indexed once per folder list: by project, with each folder's original order. */
type ProjectFoldersIndex = Readonly<{
  byProject: ReadonlyMap<string, DevNavProjectFolder[]>
  indexOf: ReadonlyMap<DevNavProjectFolder, number>
  localByRepo: ReadonlyMap<string, DevNavProjectFolder>
}>

const projectFoldersIndexCache = new WeakMap<readonly DevNavProjectFolder[], ProjectFoldersIndex>()

function projectFoldersIndex(folders: readonly DevNavProjectFolder[]): ProjectFoldersIndex {
  const known = projectFoldersIndexCache.get(folders)
  if (known) return known
  const byProject = new Map<string, DevNavProjectFolder[]>()
  const indexOf = new Map<DevNavProjectFolder, number>()
  const localByRepo = new Map<string, DevNavProjectFolder>()
  folders.forEach((folder, index) => {
    indexOf.set(folder, index)
    const list = byProject.get(folder.projectId)
    if (list) list.push(folder)
    else byProject.set(folder.projectId, [folder])
    if (folder.hostId === 'local' && folder.repoId)
      localByRepo.set(`${folder.projectId}\u0000${folder.repoId}`, folder)
  })
  const index = { byProject, indexOf, localByRepo }
  projectFoldersIndexCache.set(folders, index)
  return index
}

/** The sidebar heading Sandbox sessions are listed under, after the project's worktrees. */
export const SANDBOX_LEAF_GROUP = 'Sandboxes'

function bindingLeaves(
  binding: DevNavBinding,
  projectId: string,
  records: readonly DevNavWorktreeRecord[],
  input: DevNavInput,
  targets: Map<string, DevNavLeafTarget>,
  hosts: FolderHosts,
  /** The row the leaves are listed under: the project's own, or one of its instances. */
  rowId: string = projectId
): NavLeaf[] {
  const liveSessions = binding.sessions.filter((session) => session.state !== 'archived')
  const byWorktree = new Map<string, DevNavSession[]>()
  // A Sandbox session starts from the project's checkout and so names its worktree, but it runs in
  // its own guest: it never shares the checkout's row or tab with a Local session there (#336
  // Q11/Q12, where the sandbox's tab read Local and the Local session's tab went missing).
  const sandboxSessions: DevNavSession[] = []
  for (const session of liveSessions) {
    if (session.worktreeId === undefined) continue
    if (session.executionMode === 'sandbox') {
      sandboxSessions.push(session)
      continue
    }
    const list = byWorktree.get(session.worktreeId)
    if (list) list.push(session)
    else byWorktree.set(session.worktreeId, [session])
  }
  const sessionsOn = (worktreeId: string) => byWorktree.get(worktreeId) ?? []
  const leaves: NavLeaf[] = []
  const covered = new Set<string>()

  // A remote-only project is a managed bare clone: worktrees only, never a
  // checkout row, whatever the list reports.
  const remoteOnly = binding.source === 'remote_only'
  // The main folder's checkout leads the project's other folders: the tree lists checkouts most
  // recent first, so it takes the latest order stamp.
  const mainRepo = binding.repoIds?.[0]
  const rank = (record: DevNavWorktreeRecord) =>
    record.kind === 'primary' && record.repoId === mainRepo ? 1 : 0
  records
    .toSorted((left, right) => rank(left) - rank(right))
    .forEach((record, index) => {
      if (record.archived) return
      if (remoteOnly && record.kind === 'primary') return
      covered.add(record.id)
      const sessions = sessionsOn(record.id)
      const checkout = record.kind === 'primary'
      // Its folder is gone: only sessions still open in it keep its row and tab.
      if (record.unusable && !checkout && sessions.length === 0) return
      // The checkout is labelled with what it actually has checked out.
      const rawBranchRef = checkout
        ? (record.headRef ?? record.branchRef)
        : (record.branchRef ?? record.headRef)
      const branchRef = rawBranchRef === undefined ? undefined : displayBranch(rawBranchRef)
      const diff = input.diffs?.get(record.id)
      // With more than one folder here, two checkouts on one branch read alike: each names its folder.
      // So does a checkout with no branch to name: a detached HEAD, or a folder without Git.
      const folderTitle =
        checkout &&
        !record.title &&
        ((binding.repoIds?.length ?? 0) > 1 || !rawBranchRef) &&
        record.canonicalRoot
          ? record.canonicalRoot.split(/[\\/]/).filter(Boolean).at(-1)
          : undefined
      targets.set(record.id, { leafId: record.id, projectId, worktree: record, sessions })
      leaves.push({
        id: record.id,
        kind: checkout ? 'checkout' : 'worktree',
        projectId: rowId,
        worktreeId: record.id,
        ...(record.taskId ? { taskId: record.taskId } : {}),
        ...(record.title ? { title: record.title } : folderTitle ? { title: folderTitle } : {}),
        ...(branchRef ? { branchRef } : {}),
        ...(record.unusable && !checkout ? { secondaryLine: 'Folder missing' } : {}),
        ...leafStatus(input.runs, sessions, record.taskId, input.taskStates, input.terminals),
        ...(diff ? { diff: { added: diff.added, removed: diff.removed } } : {}),
        lastActivityAt: orderTimestamp(index),
        ...hosts.local(projectId, record.repoId),
      })
    })

  // Each Sandbox session is a row of its own, over the checkout it started from.
  const listedById = new Map(records.map((record) => [record.id, record]))
  sandboxSessions.forEach((session, offset) => {
    const id = sessionLeafId(session.id)
    const record = session.worktreeId ? listedById.get(session.worktreeId) : undefined
    targets.set(id, {
      leafId: id,
      projectId,
      ...(record && !record.archived ? { worktree: record } : {}),
      sessions: [session],
    })
    leaves.push({
      id,
      kind: 'worktree',
      projectId: rowId,
      title: session.title || 'Sandbox',
      ...leafStatus(input.runs, [session], undefined, input.taskStates, input.terminals),
      lastActivityAt: orderTimestamp(records.length + offset),
      ...localHostOf(input),
      // Listed under their own heading, never under Worktrees: a sandbox is not a worktree
      // (#336 Q11).
      group: SANDBOX_LEAF_GROUP,
    })
  })

  // A live session on a worktree the list did not report (a refused or
  // failed read, or a record not yet listed) keeps a leaf of its own.
  const orphanWorktrees = new Map<string, DevNavSession[]>()
  for (const session of liveSessions) {
    if (!session.worktreeId || covered.has(session.worktreeId)) continue
    if (session.executionMode === 'sandbox') continue
    const list = orphanWorktrees.get(session.worktreeId) ?? []
    list.push(session)
    orphanWorktrees.set(session.worktreeId, list)
  }
  let index = records.length + sandboxSessions.length
  for (const [worktreeId, sessions] of orphanWorktrees) {
    targets.set(worktreeId, { leafId: worktreeId, projectId, sessions })
    leaves.push({
      id: worktreeId,
      kind: 'worktree',
      projectId: rowId,
      worktreeId,
      title: sessions.at(-1)?.title ?? 'Session',
      ...leafStatus(input.runs, sessions, undefined, input.taskStates, input.terminals),
      lastActivityAt: orderTimestamp(index++),
      ...localHostOf(input),
    })
  }

  return sortProjectLeaves(leaves)
}

/**
 * Worktrees OFF: the project is the checkout, so it lists one row per live session and nothing
 * else (no "main" row, no divider). The checkout's actions sit on the project row. Its record stays
 * a target, so the project's actions and "New session" can still find it, but it has no row: the
 * session targets are set first so a session's own row is the one `leafIdForSession` finds.
 */
function checkoutSessionLeaves(
  binding: DevNavBinding,
  projectId: string,
  records: readonly DevNavWorktreeRecord[],
  input: DevNavInput,
  targets: Map<string, DevNavLeafTarget>,
  sourceControl: DevNavSourceControl,
  rowId: string = projectId
): NavLeaf[] {
  const kept = new Set(sourceControl.keptWorktrees ?? [])
  const closing = new Set(sourceControl.closingSessions ?? [])
  const liveSessions = binding.sessions.filter(
    (session) =>
      session.state !== 'archived' &&
      !(closing.has(session.id) && session.worktreeId !== undefined && kept.has(session.worktreeId))
  )
  const listed = records.filter((record) => !record.archived)
  const primary = listed.find((record) => record.kind === 'primary')
  const branches = new Map(
    sourceControl.sessionBranches.map((entry) => [entry.sessionId, entry.branch])
  )
  const leaves: NavLeaf[] = []

  liveSessions.forEach((session, index) => {
    const id = sessionLeafId(session.id)
    const worktree =
      listed.find((record) => record.id === session.worktreeId) ??
      (session.worktreeId === undefined ? primary : undefined)
    // A session that chose a worktree (GitButler never blocks one) names the worktree's branch.
    const branch =
      branches.get(session.id) ??
      (worktree && worktree.kind !== 'primary' ? worktree.branchRef : undefined)
    targets.set(id, {
      leafId: id,
      projectId,
      ...(worktree ? { worktree } : {}),
      sessions: [session],
    })
    leaves.push({
      id,
      kind: 'worktree',
      projectId: rowId,
      title: session.title || 'Session',
      ...(branch ? { secondaryLine: displayBranch(branch) } : {}),
      ...leafStatus(input.runs, [session], undefined, input.taskStates, input.terminals),
      lastActivityAt: orderTimestamp(index),
      ...localHostOf(input),
    })
  })

  // A Worktree session's own worktree whose tab was closed with the worktree kept: a row of its
  // own while no live session works there, so its tab stays and a click starts a session in it.
  listed
    .filter(
      (record) =>
        kept.has(record.id) &&
        record.kind === 'managed' &&
        !record.unusable &&
        !liveSessions.some((session) => session.worktreeId === record.id)
    )
    .forEach((record, index) => {
      targets.set(record.id, { leafId: record.id, projectId, worktree: record, sessions: [] })
      const branchRef = record.branchRef ?? record.headRef
      leaves.push({
        id: record.id,
        kind: 'worktree',
        projectId: rowId,
        worktreeId: record.id,
        ...(record.title ? { title: record.title } : {}),
        ...(branchRef ? { branchRef: displayBranch(branchRef) } : {}),
        status: 'idle',
        lastActivityAt: orderTimestamp(liveSessions.length + index),
        ...localHostOf(input),
      })
    })

  if (primary) {
    targets.set(primary.id, {
      leafId: primary.id,
      projectId,
      worktree: primary,
      sessions: liveSessions.filter((session) => session.worktreeId === primary.id),
    })
  }

  return sortProjectLeaves(leaves)
}

/** Build the Dev sidebar tree and its leaf lookups. */
export function buildDevNavSource(input: DevNavInput): DevNavSource {
  const targets = new Map<string, DevNavLeafTarget>()
  const entries = new Map<string, DevNavProjectEntry>()
  const recordsByProject = new Map<string, DevNavWorktreeRecord[]>()
  const fixtureRecords = input.bindings.flatMap((binding) => binding.worktrees ?? [])
  const recorded = new Set<string>()
  for (const record of [...input.worktrees, ...fixtureRecords]) {
    const key = `${record.projectId}\u0000${record.id}`
    if (recorded.has(key)) continue
    recorded.add(key)
    const list = recordsByProject.get(record.projectId)
    if (list) list.push(record)
    else recordsByProject.set(record.projectId, [record])
  }
  const bindingsById = new Map(input.bindings.map((binding) => [binding.id, binding]))
  const hiddenBindingIds: string[] = []

  // Each machine's host mark, worked out once: its folders under a project and its own row use it.
  const machineDisplays = new Map(
    (input.locations ?? []).map((location) => {
      const display = resolveHostDisplay({
        hostId: sshFolderHostId(location.machine),
        name: location.machine,
        ...(location.nickname ? { nickname: location.nickname } : {}),
        ...(location.kind ? { kind: location.kind } : {}),
        ...(location.hostname ? { hostname: location.hostname } : {}),
        reach: machineReach(location.connection),
      })
      return [location.machine, { display, host: navHostOf(display) }] as const
    })
  )
  const hostTitles = new Map<FolderHostId, string>(
    [...machineDisplays].map(([machine, { display }]) => [sshFolderHostId(machine), display.title])
  )
  const projectFolders = input.projectFolders ?? NO_PROJECT_FOLDERS
  // A project's folders and each folder's original index, indexed once per folder list:
  // every project row and host mark reads only its own project's folders. Scanning all
  // folders for each project/leaf cost projects × folders plus leaves × folders.
  const {
    byProject: foldersByProject,
    indexOf: folderIndex,
    localByRepo: localFolderByRepo,
  } = projectFoldersIndex(projectFolders)
  const projectFoldersOf = (projectId: string): readonly DevNavProjectFolder[] =>
    foldersByProject.get(projectId) ?? NO_PROJECT_FOLDERS
  const hosts: FolderHosts = {
    local(projectId, repoId) {
      const base = localHostOf(input)
      const folder =
        repoId === undefined ? undefined : localFolderByRepo.get(`${projectId}\u0000${repoId}`)
      if (!base.host || !folder) return base
      return {
        host: withAlsoOn(base.host, alsoOnNames(projectFoldersOf(projectId), folder, hostTitles)),
      }
    },
  }
  // A machine's approved folder that a project has: listed under the project, by root id.
  const locationRoots = new Map(
    (input.locations ?? []).flatMap((location) =>
      location.roots.map((root) => [root.id, { location, root }] as const)
    )
  )
  const attachedRootIds = new Set<string>()
  const locationTargets = new Map<string, DevNavLocationTarget>()
  const machineHosts = new Map<string, NavHost>()
  const folderLeaves = (
    projectId: string,
    projectName: string,
    rowId: string = projectId,
    only?: ReadonlySet<string>
  ): NavLeaf[] =>
    projectFoldersOf(projectId).flatMap((folder): NavLeaf[] => {
      if (folder.hostId === 'local' || !folder.rootId) return []
      if (only && !only.has(folder.id)) return []
      const found = locationRoots.get(folder.rootId)
      const machine = found ? machineDisplays.get(found.location.machine) : undefined
      if (!found || !machine) return []
      attachedRootIds.add(found.root.id)
      const { location, root } = found
      locationTargets.set(root.id, {
        leafId: root.id,
        machine: location.machine,
        connection: location.connection,
        root,
        machineTitle: machine.display.title,
        project: { id: projectId, name: projectName, folderId: folder.id },
      })
      return [
        {
          id: root.id,
          kind: 'worktree',
          projectId: rowId,
          title: folder.label ?? root.label,
          status: root.status,
          ...(root.statusDetail ? { statusDetail: root.statusDetail } : {}),
          lastActivityAt: orderTimestamp(folderIndex.get(folder) ?? 0),
          machine: location.machine,
          host: withAlsoOn(
            machine.host,
            alsoOnNames(projectFoldersOf(projectId), folder, hostTitles)
          ),
        },
      ]
    })

  // One row per project, machine and folder (adea#326): each folder is its own instance.
  const instanceRows = new Map<string, DevNavInstanceRow>()
  const instancesByProject = new Map<string, DevNavInstanceRow[]>()
  const extraRows: NavProject[] = []
  {
    const mainRepoIds = new Map(
      input.bindings.flatMap((binding) =>
        binding.repoIds?.[0] ? [[binding.id, binding.repoIds[0]] as const] : []
      )
    )
    const localFacts: DevNavInstanceHost = {
      title: input.localHost?.title ?? 'This computer',
      ...(input.localOs ? { os: input.localOs } : {}),
      off: false,
    }
    const reachWords: Readonly<Record<string, string>> = {
      reachable: 'reachable',
      connecting: 'connecting',
      needs_login: 'needs a login',
      unreachable: 'unreachable',
    }
    const machineFacts = new Map<FolderHostId, DevNavInstanceHost>(
      [...machineDisplays].map(([machine, { display }]) => [
        sshFolderHostId(machine),
        {
          title: display.title,
          kind: display.kind,
          ...(reachWords[display.state] ? { reach: reachWords[display.state] } : {}),
          off: display.off,
        },
      ])
    )
    for (const instance of navProjectInstances(projectFolders, mainRepoIds)) {
      const facts = instance.hostId === 'local' ? localFacts : machineFacts.get(instance.hostId)
      // A folder on a machine this computer no longer lists has nothing to run on: no row.
      if (!facts) continue
      const row = instanceRow(instance, facts)
      instanceRows.set(row.rowId, row)
      const list = instancesByProject.get(row.projectId) ?? []
      list.push(row)
      instancesByProject.set(row.projectId, list)
    }
  }

  /**
   * A project's leaves on this computer: every folder's, or (`repoId`) one repository's. `orphans`
   * gives the row the records and sessions no repository claims, so one row always lists them.
   */
  const localLeaves = (
    id: string,
    binding: DevNavBinding,
    rowId: string,
    only?: Readonly<{ repoId: string; orphans: boolean }>
  ): NavLeaf[] => {
    const all = recordsByProject.get(id) ?? []
    let records = all
    let rowBinding = binding
    if (only) {
      const repoOf = new Map(all.map((record) => [record.id, record.repoId]))
      records = all.filter(
        (record) => record.repoId === only.repoId || (record.repoId === undefined && only.orphans)
      )
      const own = new Set(records.map((record) => record.id))
      rowBinding = {
        ...binding,
        sessions: binding.sessions.filter((session) =>
          session.worktreeId !== undefined && repoOf.has(session.worktreeId)
            ? own.has(session.worktreeId)
            : only.orphans
        ),
      }
    }
    // A remote-only project has no checkout to share, so it keeps its worktrees.
    const control = input.sourceControl
    const sharedCheckout =
      control?.worktrees === false && binding.source !== 'remote_only' && binding.source !== 'none'
        ? control
        : undefined
    return sharedCheckout
      ? checkoutSessionLeaves(rowBinding, id, records, input, targets, sharedCheckout, rowId)
      : bindingLeaves(rowBinding, id, records, input, targets, hosts, rowId)
  }

  const projectFor = (
    id: string,
    name: string,
    sortOrder: number,
    binding: DevNavBinding | undefined,
    cloud: DevNavCloudProject | undefined
  ): NavProject => {
    entries.set(id, { ...(cloud ? { cloud } : {}), ...(binding ? { binding } : {}) })
    const rows = instancesByProject.get(id) ?? []
    const main = rows.find((row) => row.main)
    const shared = {
      ...(cloud?.iconKey ? { iconKey: cloud.iconKey } : {}),
      ...(cloud?.accent !== undefined ? { accent: cloud.accent } : {}),
    }
    // One folder (nearly every project) or none listed: the project row is as it always was.
    if (rows.length <= 1) {
      const local = binding ? localLeaves(id, binding, id) : []
      // The project's folder on another machine follows, with its machine's mark.
      const remote = folderLeaves(id, name)
      return {
        id,
        name,
        ...shared,
        source: binding ? (binding.source ?? 'local_repo') : 'none',
        sortOrder,
        leaves: remote.length === 0 ? local : [...local, ...sortProjectLeaves(remote)],
      }
    }
    // Several folders (a project from before adea#326): the main folder keeps the project row and
    // every other folder is a row of its own, listed right after it, so the same repository on two
    // machines reads as two projects.
    // Records and sessions no repository claims are listed on the first row here.
    const orphanRow = rows.find((row) => row.hostId === 'local' && row.repoId)
    const leavesOf = (row: DevNavInstanceRow | undefined, rowId: string): NavLeaf[] => {
      if (!row) return []
      if (row.hostId === 'local')
        return binding && row.repoId
          ? localLeaves(id, binding, rowId, { repoId: row.repoId, orphans: row === orphanRow })
          : []
      return sortProjectLeaves(folderLeaves(id, name, rowId, new Set([row.folderId])))
    }
    rows
      .filter((row) => !row.main)
      .forEach((row, index) => {
        extraRows.push({
          id: row.rowId,
          name,
          ...shared,
          source: row.hostId === 'local' && binding ? (binding.source ?? 'local_repo') : 'none',
          sortOrder: sortOrder + (index + 1) / 1000,
          leaves: leavesOf(row, row.rowId),
        })
      })
    return {
      id,
      name,
      ...shared,
      source:
        main && main.hostId !== 'local'
          ? 'none'
          : binding
            ? (binding.source ?? 'local_repo')
            : 'none',
      sortOrder,
      leaves: leavesOf(main, id),
    }
  }

  let projects: NavProject[]
  if (input.cloudProjects) {
    const cloudIds = new Set(input.cloudProjects.map((project) => project.id))
    for (const binding of input.bindings)
      if (!cloudIds.has(binding.id)) hiddenBindingIds.push(binding.id)
    projects = input.cloudProjects.map((cloud) =>
      projectFor(cloud.id, cloud.name, cloud.sortOrder, bindingsById.get(cloud.id), cloud)
    )
  } else {
    projects = input.bindings.map((binding, index) =>
      projectFor(binding.id, binding.name, index, binding, undefined)
    )
  }

  // Machines come after the cloud projects: a machine row, then its approved folders as leaves.
  // Each folder carries its machine's host mark, so it reads as remote in any grouping. A folder
  // a project has is listed under that project instead; the machine row keeps the others.
  const machineProjects: NavProject[] = (input.locations ?? []).map((location, order) => {
    const projectId = machineProjectId(location.machine)
    const { display, host } = machineDisplays.get(location.machine)!
    machineHosts.set(projectId, host)
    const leaves = location.roots.flatMap((root, index): NavLeaf[] => {
      if (attachedRootIds.has(root.id)) return []
      locationTargets.set(root.id, {
        leafId: root.id,
        machine: location.machine,
        connection: location.connection,
        root,
        machineTitle: display.title,
      })
      return [
        {
          id: root.id,
          kind: 'worktree',
          projectId,
          title: root.label,
          status: root.status,
          ...(root.statusDetail ? { statusDetail: root.statusDetail } : {}),
          lastActivityAt: orderTimestamp(index),
          machine: location.machine,
          host,
        },
      ]
    })
    return {
      id: projectId,
      name: display.title,
      iconKey: 'server',
      source: 'none',
      sortOrder: 1_000_000 + order,
      leaves: sortProjectLeaves(leaves),
      machine: { connection: location.connection },
    }
  })
  // A project's other folders follow it, in order.
  projects = projects.flatMap((project) => [
    project,
    ...extraRows.filter((row) => instanceRows.get(row.id)?.projectId === project.id),
  ])
  projects = [...projects, ...machineProjects]

  // Machines this computer controls directly (adea#315): one row per project there, each with the
  // machine's host mark, its sessions as leaves. A machine with no project yet keeps a bare row.
  const peerTargets = new Map<string, DevNavPeerTarget>()
  const peerProjects = new Map<string, DevNavPeerProjectTarget>()
  const peerRows: NavProject[] = (input.peers ?? []).flatMap((peer, order) => {
    const display = resolveHostDisplay({
      hostId: directFolderHostId(peer.machineId),
      name: peer.name,
      ...(peer.nickname ? { nickname: peer.nickname } : {}),
      ...(peer.kind ? { kind: peer.kind } : {}),
      reach: directMachineReach(peer.state),
    })
    const host = navHostOf(display)
    const base = 2_000_000 + order * 1_000
    if (peer.waiting || peer.projects.length === 0) {
      const id = peerProjectId(peer.machineId)
      machineHosts.set(id, host)
      return [
        {
          id,
          // Its person is asked on that machine; nothing here can answer for them.
          name: peer.waiting ? `${display.title} · Approve on ${display.title}` : display.title,
          iconKey: 'server',
          source: 'none',
          sortOrder: base,
          leaves: [],
          machine: { connection: peer.state === 'reachable' ? 'connected' : 'unreachable' },
        } satisfies NavProject,
      ]
    }
    return peer.projects.map((project, index): NavProject => {
      const id = peerProjectId(peer.machineId, project.id)
      machineHosts.set(id, host)
      peerProjects.set(id, {
        machineId: peer.machineId,
        machineTitle: display.title,
        scope: peer.scope,
        access: peer.access,
        ...(peer.worktreeSessions ? { worktreeSessions: true as const } : {}),
        ...(peer.sandboxSessions ? { sandboxSessions: true as const } : {}),
        project: { id: project.id, name: project.name },
      })
      const leaves = project.sessions.map((session, at): NavLeaf => {
        const leafId = peerSessionLeafId(peer.machineId, session.id)
        peerTargets.set(leafId, {
          leafId,
          machineId: peer.machineId,
          machineTitle: display.title,
          scope: peer.scope,
          access: peer.access,
          projectId: project.id,
          projectName: project.name,
          session,
        })
        return {
          id: leafId,
          kind: 'worktree',
          projectId: id,
          title: session.title,
          status: PEER_SESSION_STATUS[session.state],
          lastActivityAt: orderTimestamp(at),
          machine: display.title,
          host,
        }
      })
      return {
        id,
        name: `${project.name} on ${display.title}`,
        iconKey: 'server',
        source: 'none',
        sortOrder: base + index,
        leaves: sortProjectLeaves(leaves),
      }
    })
  })
  projects = [...projects, ...peerRows]

  const known = input.workspaces.find(({ id }) => id === input.activeWorkspaceId)
  const active: DevNavWorkspaceInput = known ?? {
    id: input.activeWorkspaceId,
    name: input.activeWorkspaceName ?? 'Workspace',
    logo: { kind: 'monogram' },
    accent: null,
    sortOrder: input.workspaces.length,
  }
  const workspaces: NavWorkspace[] = [
    {
      id: active.id,
      name: active.name,
      logo: active.logo,
      accent: active.accent,
      sortOrder: active.sortOrder,
      projects,
    },
  ]

  return {
    tree: { activeWorkspaceId: input.activeWorkspaceId, workspaces },
    targets,
    projects: entries,
    hiddenBindingIds,
    locationTargets,
    machineHosts,
    peerTargets,
    peerProjects,
    instanceRows,
  }
}

/** The leaf that shows a session: the leaf of the session's worktree. */
export function leafIdForSession(
  source: Pick<DevNavSource, 'targets'>,
  sessionId: string | undefined
): string | undefined {
  if (!sessionId) return undefined
  for (const target of source.targets.values())
    if (target.sessions.some((session) => session.id === sessionId)) return target.leafId
  return undefined
}

/**
 * The session selecting a leaf opens: the current selection when it already
 * lives on the leaf, otherwise the leaf's most recent live session (the last
 * one the register lists). Undefined when the leaf has none yet.
 */
export function sessionForLeaf(
  target: Pick<DevNavLeafTarget, 'sessions'>,
  currentSessionId?: string
): string | undefined {
  if (currentSessionId && target.sessions.some((session) => session.id === currentSessionId))
    return currentSessionId
  return target.sessions.at(-1)?.id
}

/**
 * The worktree ids whose diff counts are on screen: worktree leaves of
 * expanded projects in the active workspace, in tree order, at most one
 * `dev.worktree.diffSummary` batch. Checkout rows show no diff counts, and a
 * leaf derived from a session (no listed record) has nothing to read.
 */
export function visibleDiffWorktreeIds(
  source: Pick<DevNavSource, 'tree' | 'targets'>,
  collapsedProjectIds: ReadonlySet<string>,
  limit = DIFF_SUMMARY_BATCH_LIMIT
): string[] {
  const tree = source.tree
  const active = tree.workspaces.find((workspace) => workspace.id === tree.activeWorkspaceId)
  const ids: string[] = []
  const projects = (active?.projects ?? []).toSorted(
    (left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name)
  )
  for (const project of projects) {
    if (collapsedProjectIds.has(project.id)) continue
    for (const leaf of project.leaves) {
      // Only listed records have a diff to read; a session-derived leaf has none.
      if (leaf.kind !== 'worktree' || !leaf.worktreeId) continue
      if (!source.targets.get(leaf.id)?.worktree) continue
      ids.push(leaf.worktreeId)
      if (ids.length >= limit) return ids
    }
  }
  return ids
}

/**
 * The register's flat projection as sidebar bindings, in projection order.
 * The label is the host-supplied cloud project name, or the short project id.
 */
export function devBindingsFromProjection(
  projection: DevWorkspaceProjection,
  names?: DevProjectNames
): DevNavBinding[] {
  return projection.projects.map((project) => ({
    id: project.id,
    name: devProjectDisplayName(project.id, names),
    repository: project.repoIds[0] ?? '',
    repoIds: project.repoIds,
    branch: project.branch,
    ...(project.source === undefined ? {} : { source: project.source }),
    ...(project.version === undefined ? {} : { version: project.version }),
    ...(project.executionMode === undefined ? {} : { executionMode: project.executionMode }),
    sessions: project.sessions,
  }))
}
