import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import type { AgentSummary, ProjectSummary, TaskFollowUpCommand, TaskSummary } from '@adea-ai/types'
import {
  taskOverviewItem,
  type TaskOverviewItem,
  type TaskTurnSignal,
} from '@adea-ai/workspace-ui/task-overview-model'
import { taskReopenTarget } from '@adea-ai/workspace-ui/task-reopen'
import { readTaskSignals, type SettledTaskSignals } from '@adea-ai/workspace-ui/task-signals'
import { createSignal, onSettled } from 'solid-js'

import { refreshGap } from './data-use'
import { recordOpenJobs } from './home-lead-read'
import { remoteClient } from './remote-client'
import { refreshWhileVisible } from './remote-dev-watch'
import { remoteNames } from './remote-names'
import { RemoteSignedOutError } from './remote-machines'
import { summarizeTaskItems } from './remote-task-summary'

/** A workspace tasks can be added to: its agents and projects, for the pickers and the rows. */
export type RemoteTaskWorkspace = Readonly<{
  id: string
  name: string
  isPersonal?: boolean
  canDelete?: boolean
  agents: readonly Readonly<{ id: string; name: string; isLead: boolean }>[]
  projects: readonly Readonly<{ id: string; name: string }>[]
}>

/** Every task the account can see, whatever conversation is open. */
type RemoteTasks = Readonly<{
  items: readonly TaskOverviewItem[]
  workspaces: readonly RemoteTaskWorkspace[]
  /** Workspaces whose tasks could not be read; the last read's are kept in `items`. */
  failed: readonly Readonly<{ id: string; name: string }>[]
}>

type TasksClient = Pick<
  AgentHqApiClient,
  | 'listWorkspaces'
  | 'listTasks'
  | 'listAgents'
  | 'listProjects'
  | 'getAwaitingLeadTurns'
  | 'getActiveLeadTurns'
  | 'getChannelLeadTurns'
> &
  Partial<Pick<AgentHqApiClient, 'getLeadTurnChildren'>>

const signedOut = (error: unknown) => error instanceof ApiClientError && error.status === 401
/** The account lost the workspace: its tasks go, rather than staying from the last read. */
const refused = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 403 || error.status === 404)
const turnOver = (state: string) =>
  state === 'completed' || state === 'failed' || state === 'cancelled' || state === 'timed_out'

/** Agents and projects change rarely, so a poll reads them again only this often. */
const DIRECTORY_MS = 5 * 60_000

const EMPTY_ITEMS: readonly TaskOverviewItem[] = []
const EMPTY_NOTES: ReadonlyMap<string, TaskNote> = new Map()
const EMPTY_SIGNALS: Awaited<ReturnType<typeof readTaskSignals>> = new Map()
const EMPTY_DIRECTORY: Directory = { at: 0, agents: [], projects: [], leadId: undefined }

type TaskNote = NonNullable<TaskOverviewItem['note']>

type Directory = Readonly<{
  at: number
  agents: RemoteTaskWorkspace['agents']
  projects: RemoteTaskWorkspace['projects']
  leadId: string | undefined
}>

const STARTER_COPY = {
  own_computer: 'Waiting for ADEA to be open on your computer.',
  owner_or_admin: 'Waiting for an owner’s or admin’s computer.',
} as const

/**
 * Why each queued task has not started, matching `taskWaitingNotes` while reading the list once
 * and building the dependency lookup only when a queued task has dependencies.
 */
function waitingNotes(
  tasks: readonly TaskSummary[],
  leadId: string | undefined,
  readOnly: boolean
): ReadonlyMap<string, TaskNote> {
  const fallback = STARTER_COPY[readOnly ? 'owner_or_admin' : 'own_computer']
  const taskCount = tasks.length
  let byId: Map<string, TaskSummary> | undefined
  let notes: Map<string, TaskNote> | undefined
  for (let index = 0; index < taskCount; index += 1) {
    const task = tasks[index]!
    if (task.lifecycleState !== 'queued' || task.job) continue
    if (task.agentId && task.agentId !== leadId) continue
    const dependencyIds = task.dependencyIds
    const dependencyCount = dependencyIds.length
    let text: string = fallback
    if (dependencyCount > 0) {
      if (!byId) {
        byId = new Map()
        for (let at = 0; at < taskCount; at += 1) {
          const entry = tasks[at]!
          byId.set(entry.id, entry)
        }
      }
      let held: TaskSummary | undefined
      let cancelled: TaskSummary | undefined
      for (let at = 0; at < dependencyCount; at += 1) {
        const entry = byId.get(dependencyIds[at]!)
        if (!entry || entry.lifecycleState === 'completed' || entry.lifecycleState === 'archived')
          continue
        if (!held) held = entry
        if (!cancelled && entry.lifecycleState === 'cancelled') cancelled = entry
      }
      if (cancelled) {
        text = `“${cancelled.title}” was cancelled. Reopen it or remove the dependency.`
      } else if (held) {
        text = `Waiting on “${held.title}”.`
      }
    }
    if (!notes) notes = new Map()
    notes.set(task.id, { tone: 'waiting', text })
  }
  return notes ?? EMPTY_NOTES
}

const agentRow = ({ id, name, isWorkspaceLead }: AgentSummary) => ({
  id,
  name,
  isLead: isWorkspaceLead === true,
})
const projectRow = ({ id, name }: ProjectSummary) => ({ id, name })

type ProjectionEntry = {
  task: TaskSummary
  turn: TaskTurnSignal
  note: TaskNote | undefined
  timed: boolean
  at: number
  item: TaskOverviewItem
  seen: number
}

type ProjectionCache = {
  entries: Map<string, ProjectionEntry>
  items: readonly TaskOverviewItem[]
  run: number
}

const sameNote = (left: TaskNote | undefined, right: TaskNote | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.tone === right.tone &&
    left.text === right.text &&
    left.stopped === right.stopped)

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null)
    return false
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1)
      if (!sameValue(left[index], right[index])) return false
    return true
  }
  if (Array.isArray(right)) return false
  let keys = 0
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) continue
    keys += 1
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    if (!sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]))
      return false
  }
  let rightKeys = 0
  for (const key in right) if (Object.prototype.hasOwnProperty.call(right, key)) rightKeys += 1
  return keys === rightKeys
}

/** A task whose list row can be reused without changing what the row shows. */
const sameTaskSummary = (previous: TaskSummary, next: TaskSummary): boolean =>
  previous === next ||
  (previous.version === next.version &&
    previous.updatedAt === next.updatedAt &&
    sameValue(previous, next))

/**
 * Reads the account's tasks, each read building on the last: a workspace that fails keeps the
 * tasks it had (and is named in `failed`), one the account lost drops them, and agents, projects
 * and ended turns are kept between reads.
 */
export function createRemoteTasksReader(
  client: () => TasksClient,
  now: () => number = Date.now,
  /** Reads a list again once this browser can open the names in it. */
  opened: typeof remoteNames.opened = (_workspace, read) => read()
) {
  const directories = new Map<string, Directory>()
  const settled = new Map<string, SettledTaskSignals>()
  const projections = new Map<string, ProjectionCache>()
  let lastItems = new Map<string, readonly TaskOverviewItem[]>()
  let lastShownIds: string[] = []
  let lastCombined: readonly TaskOverviewItem[] = EMPTY_ITEMS
  let lastWorkspaces: readonly RemoteTaskWorkspace[] | undefined

  const directory = async (workspaceId: string): Promise<Directory> => {
    const kept = directories.get(workspaceId)
    if (kept && now() - kept.at < DIRECTORY_MS) return kept
    try {
      const [agents, projects] = await Promise.all([
        client().listAgents(workspaceId),
        client().listProjects(workspaceId),
      ])
      const agentRows = agents.map(agentRow)
      const read = {
        at: now(),
        agents: agentRows,
        projects: projects.map(projectRow),
        leadId: agentRows.find((agent) => agent.isLead)?.id,
      }
      directories.set(workspaceId, read)
      return read
    } catch (error) {
      if (signedOut(error)) throw error
      // Names only: the tasks still show without them, and the next read asks again.
      return kept ?? EMPTY_DIRECTORY
    }
  }

  const items = async (
    workspace: Parameters<typeof opened>[0],
    names: Promise<Directory>,
    readOnly: boolean
  ) => {
    const workspaceId = workspace.id
    const tasks = await opened(workspace, () => client().listTasks(workspaceId))
    recordOpenJobs(client(), workspaceId, tasks)
    let kept = settled.get(workspaceId)
    if (!kept) settled.set(workspaceId, (kept = new Map()))
    const signals = await readTaskSignals(client(), workspaceId, tasks, kept).catch(
      (error: unknown) => {
        if (signedOut(error)) throw error
        return EMPTY_SIGNALS
      }
    )
    const directoryRead = await names
    const waiting = waitingNotes(tasks, directoryRead.leadId, readOnly)
    const at = now()
    const cache = projections.get(workspaceId)
    const entries = cache?.entries ?? new Map<string, ProjectionEntry>()
    const previousItems = cache?.items
    const run = (cache?.run ?? 0) + 1
    let built: TaskOverviewItem[] | undefined
    let position = 0
    let active = 0
    const taskCount = tasks.length
    for (let index = 0; index < taskCount; index += 1) {
      const task = tasks[index]!
      if (task.lifecycleState === 'archived') continue
      const channelId = task.job ? undefined : task.conversation.channelId
      const turn = channelId ? signals.get(channelId) : undefined
      const taskId = task.id
      const note = waiting.get(taskId)
      const existing = entries.get(taskId)
      if (!existing || existing.seen !== run) active += 1
      let item: TaskOverviewItem
      if (
        existing &&
        sameTaskSummary(existing.task, task) &&
        existing.turn === turn &&
        sameNote(existing.note, note) &&
        (!existing.timed || existing.at === at)
      ) {
        existing.seen = run
        item = existing.item
      } else {
        item = taskOverviewItem(task, {
          ...(turn ? { turn } : {}),
          ...(note ? { note } : {}),
          now: at,
        })
        entries.set(taskId, {
          task,
          turn,
          note,
          timed: task.followUps != null,
          at,
          item,
          seen: run,
        })
      }
      if (!built) {
        if (!previousItems || previousItems[position] !== item) {
          built = previousItems ? previousItems.slice(0, position) : []
          built.push(item)
        }
      } else built.push(item)
      position += 1
    }
    if (entries.size !== active) {
      for (const [id, entry] of entries) if (entry.seen !== run) entries.delete(id)
    }
    let result: readonly TaskOverviewItem[]
    if (built) result = built
    else if (previousItems && previousItems.length === position) result = previousItems
    else if (position === 0) result = EMPTY_ITEMS
    else if (previousItems) result = previousItems.slice(0, position)
    else result = []
    if (cache) {
      cache.items = result
      cache.run = run
    } else {
      projections.set(workspaceId, { entries, items: result, run })
    }
    return result
  }

  return async (): Promise<RemoteTasks> => {
    try {
      const workspaces = (await client().listWorkspaces()).filter(
        (workspace) => !workspace.deletionPending
      )
      const failed: { id: string; name: string }[] = []
      const next = new Map<string, readonly TaskOverviewItem[]>()
      const rows = await Promise.all(
        workspaces.map(async (workspace): Promise<RemoteTaskWorkspace | undefined> => {
          const { id, name, isPersonal, canDelete, tasksReadOnly } = workspace
          const directoryRead = directory(id)
          const [names, read] = await Promise.all([
            directoryRead,
            items(workspace, directoryRead, tasksReadOnly === true).catch((error: unknown) => {
              if (signedOut(error)) throw error
              if (refused(error)) return undefined
              failed.push({ id, name })
              return lastItems.get(id) ?? EMPTY_ITEMS
            }),
          ])
          if (!read) return undefined
          next.set(id, read)
          return {
            id,
            name,
            ...(isPersonal === undefined ? {} : { isPersonal }),
            ...(canDelete === undefined ? {} : { canDelete }),
            agents: names.agents,
            projects: names.projects,
          }
        })
      )
      const shown: RemoteTaskWorkspace[] = []
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index]
        if (row) shown.push(row)
      }
      // Nothing answered at all: a failure to say so, not an empty list.
      if (shown.length > 0 && failed.length === shown.length && lastItems.size === 0)
        throw new Error('Tasks could not be read.')
      for (const id of projections.keys()) if (!next.has(id)) projections.delete(id)
      let sameItems = lastShownIds.length === shown.length
      if (sameItems) {
        for (let index = 0; index < shown.length; index += 1) {
          const id = shown[index]!.id
          if (lastShownIds[index] !== id || lastItems.get(id) !== next.get(id)) {
            sameItems = false
            break
          }
        }
      }
      let combined = lastCombined
      if (!sameItems) {
        const built: TaskOverviewItem[] = []
        for (let index = 0; index < shown.length; index += 1) {
          const read = next.get(shown[index]!.id)
          if (!read) continue
          for (let at = 0; at < read.length; at += 1) built.push(read[at]!)
        }
        combined = built
        lastShownIds = shown.map(({ id }) => id)
      }
      let workspaceRows: readonly RemoteTaskWorkspace[] = shown
      if (lastWorkspaces && lastWorkspaces.length === shown.length) {
        let same = true
        for (let index = 0; index < shown.length; index += 1) {
          const before = lastWorkspaces[index]!
          const after = shown[index]!
          if (
            before.id !== after.id ||
            before.name !== after.name ||
            before.isPersonal !== after.isPersonal ||
            before.canDelete !== after.canDelete ||
            before.agents !== after.agents ||
            before.projects !== after.projects
          ) {
            same = false
            break
          }
        }
        if (same) workspaceRows = lastWorkspaces
      }
      lastItems = next
      lastCombined = combined
      lastWorkspaces = workspaceRows
      return { items: combined, workspaces: workspaceRows, failed }
    } catch (error) {
      if (signedOut(error)) throw new RemoteSignedOutError('Signed out')
      throw error
    }
  }
}

type RemoteTasksState = Readonly<{
  data?: RemoteTasks
  loading: boolean
  error?: unknown
}>

const POLL_MS = 30_000

/** One shared list per page load: Home, Tasks and a conversation's panel show the same read. */
function createRemoteTasksStore(read: () => Promise<RemoteTasks>) {
  const [state, setState] = createSignal<RemoteTasksState>({ loading: true }, { ownedWrite: true })
  let generation = 0
  let users = 0
  let stop: (() => void) | undefined

  const refresh = async (): Promise<void> => {
    const run = ++generation
    setState((current) => ({ ...current, loading: true }))
    try {
      const data = await read()
      if (run === generation) setState({ data, loading: false })
    } catch (error) {
      if (run !== generation) return
      // Signed out shows nothing it read before; any other failure keeps the last list.
      setState((current) =>
        error instanceof RemoteSignedOutError || !current.data
          ? { loading: false, error }
          : { data: current.data, loading: false, error }
      )
    }
  }

  /** Puts a task just written into the list at once, dropping any read asked before the write. */
  const settle = (task: TaskSummary) => {
    generation++
    setState((current) => {
      if (!current.data) return { ...current, loading: false }
      const { items } = current.data
      let item: TaskOverviewItem | undefined
      let found = false
      let replaced = false
      let nextItems: TaskOverviewItem[] | undefined
      for (let index = 0; index < items.length; index += 1) {
        const entry = items[index]!
        if (entry.id !== task.id) continue
        found = true
        if (entry.task.version > task.version) continue
        if (!nextItems) nextItems = items.slice()
        item ??= taskOverviewItem(task)
        nextItems[index] = item
        replaced = true
      }
      if (!found) nextItems = [...items, (item ??= taskOverviewItem(task))]
      else if (!replaced) nextItems = items.slice()
      return {
        loading: false,
        data: {
          ...current.data,
          items: nextItems!,
        },
      }
    })
    void refresh()
  }

  const watch = () => {
    if (users++ === 0) {
      void refresh()
      // A slow read is left to finish: one started over it would drop its answer, again and again.
      const poll = visibleInterval(
        () => (state().loading ? undefined : refresh()),
        refreshGap(POLL_MS)
      )
      const online = () => void refresh()
      window.addEventListener('online', online)
      stop = () => {
        poll()
        window.removeEventListener('online', online)
      }
    }
    return () => {
      if (--users > 0) return
      stop?.()
      stop = undefined
    }
  }
  /** Reads once, unless a page on screen already keeps the list fresh. */
  const glance = () => {
    if (users === 0) void refresh()
  }
  return { state, refresh, settle, watch, glance }
}

const store = createRemoteTasksStore(
  createRemoteTasksReader(remoteClient, Date.now, remoteNames.opened)
)

/**
 * The account's tasks, read while the caller is on screen: every 30 seconds in a window someone is
 * using, and at once when it comes back or the connection does.
 */
export function useRemoteTasks() {
  onSettled(store.watch)
  return { state: store.state, refresh: store.refresh }
}

/** How often the frame reads the tasks on a page that shows none. */
const GLANCE_MS = 2 * 60_000

/** Whether a task waits on the person, for the frame's marks: known on every page. */
export function useTasksWaiting(): () => boolean {
  onSettled(() => {
    store.glance()
  })
  refreshWhileVisible(store.glance, () => false, GLANCE_MS)
  return () => {
    const items = store.state().data?.items
    return items ? summarizeTaskItems(items).waiting : false
  }
}

/** The working and waiting tasks as one value, so an effect runs only when a count changed. */
export function taskCounts(): string | undefined {
  const items = store.state().data?.items
  return items ? summarizeTaskItems(items).counts : undefined
}

/** Whether the last read of the tasks found the session over. Reads nothing itself. */
export const remoteTasksSignedOut = () => store.state().error instanceof RemoteSignedOutError

type ActionsClient = Pick<
  AgentHqApiClient,
  | 'createTask'
  | 'getTask'
  | 'queueTask'
  | 'reviewTask'
  | 'completeTask'
  | 'cancelTask'
  | 'setTaskFollowUp'
  | 'getChannelLeadTurns'
  | 'cancelLeadTurn'
  | 'createMessage'
>

type RemoteTaskDraft = Readonly<{
  workspaceId: string
  title: string
  objective?: string
  projectId?: string
  /** Who does it. The workspace's lead takes a queued task itself; anyone else waits for a start. */
  agent?: Readonly<{ id: string; isLead: boolean }>
}>

/** The writes the Tasks pages make, each naming the version it read, so a stale one is refused. */
export function createRemoteTaskActions(
  client: () => ActionsClient,
  settle: (task: TaskSummary) => void,
  newId: () => string = () => crypto.randomUUID(),
  /** Sends a write that names something, connecting this browser to the workspace if it has to. */
  named: <T>(workspaceId: string, write: () => Promise<T>) => Promise<T> = (_id, write) => write()
) {
  const command = (action: string, expectedVersion?: number, id = newId()) => {
    return {
      correlationId: `octy:tasks:${action}:${id}`,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      idempotencyKey: `octy-tasks:${action}:${id}`,
      requestId: id,
    }
  }
  type CreateContent = Readonly<{
    workspaceId: string
    title: string
    objective: string
    projectId?: string
    agentId?: string
  }>
  const sameCreateContent = (left: CreateContent, right: CreateContent) =>
    left.workspaceId === right.workspaceId &&
    left.title === right.title &&
    left.objective === right.objective &&
    left.projectId === right.projectId &&
    left.agentId === right.agentId
  const sameContent = (left: string | CreateContent, right: string | CreateContent): boolean =>
    typeof left === 'string'
      ? typeof right === 'string' && left === right
      : typeof right !== 'string' && sameCreateContent(left, right)
  /**
   * Runs a write that adds something. One that got no answer may have arrived, so sending the same
   * thing again keeps its id and the server adds it once.
   */
  const unanswered = new Map<string, Readonly<{ content: string | CreateContent; id: string }>>()
  const once = async <T>(
    what: string,
    content: string | CreateContent,
    write: (id: string) => Promise<T>
  ) => {
    const last = unanswered.get(what)
    const id = last && sameContent(last.content, content) ? last.id : newId()
    unanswered.set(what, { content, id })
    const answer = await write(id)
    unanswered.delete(what)
    return answer
  }
  const settled = async (write: Promise<Readonly<{ task: TaskSummary }>>) => {
    const { task } = await write
    settle(task)
    return task
  }
  /** Ends a task. One refused because another device ended it the same way is done, not failed. */
  const end = (
    { workspaceId, id }: TaskSummary,
    as: 'completed' | 'cancelled',
    write: Promise<Readonly<{ task: TaskSummary }>>
  ) =>
    settled(
      write.catch(async (error: unknown) => {
        if (!(error instanceof ApiClientError && error.status === 409)) throw error
        const now = await client()
          .getTask(workspaceId, id)
          .catch(() => undefined)
        if (now?.task.lifecycleState !== as) throw error
        return now
      })
    )
  /** Hands a task that waits on hold to the workspace's lead. */
  const start = (task: TaskSummary) =>
    settled(client().queueTask(task.workspaceId, task.id, command('queue', task.version)))
  return {
    start,
    /** Resolves `started: false` when the task was added but the lead was not asked to start it. */
    async create(
      draft: RemoteTaskDraft
    ): Promise<Readonly<{ task: TaskSummary; started: boolean }>> {
      const { workspaceId, title, objective, projectId, agent } = draft
      const input = {
        title,
        objective: objective || title,
        priority: 'normal' as const,
        ...(projectId ? { projectId } : {}),
        ...(agent ? { agentId: agent.id } : {}),
      }
      const content: CreateContent = {
        workspaceId,
        title: input.title,
        objective: input.objective,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        ...(input.agentId === undefined ? {} : { agentId: input.agentId }),
      }
      const { task } = await once('create', content, (id) =>
        named(workspaceId, () =>
          client().createTask(workspaceId, input, command('create', undefined, id))
        )
      )
      // Shown even if the next write fails: the task exists, on hold.
      settle(task)
      if (agent && !agent.isLead) return { task, started: true }
      try {
        return { task: await start(task), started: true }
      } catch {
        // It may have arrived all the same, so the list is read again.
        settle(task)
        return { task, started: false }
      }
    },
    complete: (task: TaskSummary) =>
      end(
        task,
        'completed',
        client().completeTask(task.workspaceId, task.id, command('complete', task.version))
      ),
    reopen: async (task: TaskSummary) => {
      const target = taskReopenTarget(task)
      if (!target) throw new Error('This task can’t be reopened.')
      const reopen = command('reopen', task.version)
      return settled(
        target === 'queued'
          ? client().queueTask(task.workspaceId, task.id, reopen)
          : client().reviewTask(task.workspaceId, task.id, reopen)
      )
    },
    followUp: (task: TaskSummary, input: TaskFollowUpCommand) =>
      settled(
        named(task.workspaceId, () =>
          client().setTaskFollowUp(
            task.workspaceId,
            task.id,
            input,
            command('follow-up', task.version)
          )
        )
      ),
    /**
     * Cancels the task, then stops the turn working on it. The record goes first: it is what every
     * device shows, and a machine that is offline cannot be asked to stop.
     * Resolves `stopped: false` when a turn may still be running.
     */
    async cancel(task: TaskSummary): Promise<Readonly<{ stopped: boolean }>> {
      await end(
        task,
        'cancelled',
        client().cancelTask(task.workspaceId, task.id, command('cancel', task.version))
      )
      const channelId = task.conversation.channelId
      if (!channelId || task.lifecycleState !== 'in_progress') return { stopped: true }
      const runningTurns = async () =>
        (await client().getChannelLeadTurns(task.workspaceId, channelId, { limit: 5 })).leadTurns
      try {
        const leadTurns = await runningTurns()
        let count = 0
        let first: (typeof leadTurns)[number] | undefined
        let matched: (typeof leadTurns)[number] | undefined
        let checks: Set<string> | undefined
        const known = () => {
          if (checks) return checks
          checks = new Set()
          const followUps = task.followUps
          if (followUps) {
            for (let index = 0; index < followUps.length; index += 1) {
              const intentId = followUps[index]!.intentId
              if (intentId !== undefined) checks.add(intentId)
            }
          }
          return checks
        }
        for (let index = 0; index < leadTurns.length; index += 1) {
          const candidate = leadTurns[index]!
          if (turnOver(candidate.state)) continue
          count += 1
          if (count === 1) {
            first = candidate
            continue
          }
          if (count === 2) {
            const followUps = known()
            if (first && followUps.has(first.intentId)) matched = first
          }
          if (!matched && known().has(candidate.intentId)) matched = candidate
        }
        if (count === 0) return { stopped: true }
        const turn = count === 1 ? first : matched
        // Several run and none is known to be the task's: none is stopped in its place.
        if (!turn) return { stopped: false }
        try {
          await client().cancelLeadTurn(task.workspaceId, turn.intentId)
        } catch {
          // An agent can take longer to stop than its answer may take: the turn says it is stopping.
          const turns = await runningTurns()
          let now: (typeof leadTurns)[number] | undefined
          for (let index = 0; index < turns.length; index += 1) {
            const candidate = turns[index]!
            if (turnOver(candidate.state)) continue
            if (candidate.intentId === turn.intentId) {
              now = candidate
              break
            }
          }
          return { stopped: !now || now.state === 'cancelling' }
        }
        return { stopped: true }
      } catch {
        return { stopped: false }
      }
    },
    async reply(task: TaskSummary, text: string): Promise<void> {
      const channelId = task.conversation.channelId
      if (!channelId) throw new Error('This task has no conversation to reply in.')
      await once(`reply:${task.id}`, text, (id) =>
        client().createMessage(task.workspaceId, channelId, {
          bodyText: text,
          idempotencyKey: `octy-tasks:reply:${id}`,
          leadTurn: true,
          mentions: [],
        })
      )
    },
  }
}

export const remoteTaskActions = createRemoteTaskActions(
  remoteClient,
  store.settle,
  undefined,
  (id, write) =>
    remoteNames.named(
      store.state().data?.workspaces.find((workspace) => workspace.id === id) ?? { id },
      write
    )
)

/** What a list of tasks is narrowed to, beside its search, statuses and project. */
export type RemoteTaskScope = Readonly<{
  workspaceId?: string
  agentId?: string
  /** One conversation's tasks, for the panel beside it. */
  channelId?: string
}>

export function inRemoteTaskScope(item: TaskOverviewItem, scope: RemoteTaskScope): boolean {
  return (
    (scope.workspaceId === undefined || item.task.workspaceId === scope.workspaceId) &&
    (scope.agentId === undefined || item.task.agentId === scope.agentId) &&
    (scope.channelId === undefined || item.channelId === scope.channelId)
  )
}

const workspaceIndexes = new WeakMap<
  readonly RemoteTaskWorkspace[],
  Map<string, RemoteTaskWorkspace>
>()
const agentIndexes = new WeakMap<RemoteTaskWorkspace['agents'], Map<string, string>>()

function workspaceIndex(workspaces: readonly RemoteTaskWorkspace[]) {
  let index = workspaceIndexes.get(workspaces)
  if (!index) {
    index = new Map()
    const count = workspaces.length
    for (let at = 0; at < count; at += 1) {
      const workspace = workspaces[at]!
      const id = workspace.id
      if (!index.has(id)) index.set(id, workspace)
    }
    workspaceIndexes.set(workspaces, index)
  }
  return index
}

function agentIndex(agents: RemoteTaskWorkspace['agents']) {
  let index = agentIndexes.get(agents)
  if (!index) {
    index = new Map()
    const count = agents.length
    for (let at = 0; at < count; at += 1) {
      const agent = agents[at]!
      const id = agent.id
      if (!index.has(id)) index.set(id, agent.name)
    }
    agentIndexes.set(agents, index)
  }
  return index
}

/** `Octy · Acme`: whose task it is, with its workspace when the account has more than one. */
export function remoteTaskContext(
  item: TaskOverviewItem,
  workspaces: readonly RemoteTaskWorkspace[]
): string | undefined {
  const workspace = workspaceIndex(workspaces).get(item.task.workspaceId)
  const agent = workspace
    ? agentIndex(workspace.agents).get(item.task.agentId as string)
    : undefined
  const workspaceName = workspaces.length > 1 ? workspace?.name : undefined
  if (agent && workspaceName) return `${agent} · ${workspaceName}`
  return agent || workspaceName || undefined
}

/** A task's page. */
export const remoteTaskPath = (task: Readonly<{ workspaceId: string; id: string }>) =>
  `/tasks/${encodeURIComponent(task.workspaceId)}/${encodeURIComponent(task.id)}`

/**
 * Replies begun and not sent, by task, for this page load only: they outlive a trip to another page, but
 * are message text, so they never reach storage. A task that resolved or left the list takes its
 * draft with it.
 */
export function createTaskReplyDrafts() {
  const drafts = new Map<string, string>()
  return {
    get: (taskId: string) => drafts.get(taskId) ?? '',
    set: (taskId: string, text: string) => {
      if (text) drafts.set(taskId, text)
      else drafts.delete(taskId)
    },
    keepOnly: (open: ReadonlySet<string>) => {
      for (const taskId of drafts.keys()) if (!open.has(taskId)) drafts.delete(taskId)
    },
  }
}

/** The page load's one set of drafts. Signing in or out loads the page again, which drops them. */
export const taskReplyDrafts = createTaskReplyDrafts()
