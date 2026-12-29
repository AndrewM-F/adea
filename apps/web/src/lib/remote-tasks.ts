import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import { visibleInterval } from '@adea-ai/state/visible-interval'
import type { AgentSummary, ProjectSummary, TaskFollowUpCommand, TaskSummary } from '@adea-ai/types'
import { taskOverviewItem, type TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'
import { taskReopenTarget } from '@adea-ai/workspace-ui/task-reopen'
import { readTaskSignals, type SettledTaskSignals } from '@adea-ai/workspace-ui/task-signals'
import { taskWaitingNotes } from '@adea-ai/workspace-ui/task-waiting'
import { createSignal, onSettled } from 'solid-js'

import { refreshGap } from './data-use'
import { recordOpenJobs } from './home-lead-read'
import { remoteClient } from './remote-client'
import { refreshWhileVisible } from './remote-dev-watch'
import { remoteNames } from './remote-names'
import { RemoteSignedOutError } from './remote-machines'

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

/** Agents and projects change rarely, so a poll reads them again only this often. */
const DIRECTORY_MS = 5 * 60_000

type Directory = Readonly<{
  at: number
  agents: RemoteTaskWorkspace['agents']
  projects: RemoteTaskWorkspace['projects']
}>

const agentRow = ({ id, name, isWorkspaceLead }: AgentSummary) => ({
  id,
  name,
  isLead: isWorkspaceLead === true,
})
const projectRow = ({ id, name }: ProjectSummary) => ({ id, name })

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
  let lastItems = new Map<string, readonly TaskOverviewItem[]>()

  const directory = async (workspaceId: string): Promise<Directory> => {
    const kept = directories.get(workspaceId)
    if (kept && now() - kept.at < DIRECTORY_MS) return kept
    try {
      const [agents, projects] = await Promise.all([
        client().listAgents(workspaceId),
        client().listProjects(workspaceId),
      ])
      const read = { at: now(), agents: agents.map(agentRow), projects: projects.map(projectRow) }
      directories.set(workspaceId, read)
      return read
    } catch (error) {
      if (signedOut(error)) throw error
      // Names only: the tasks still show without them, and the next read asks again.
      return kept ?? { at: 0, agents: [], projects: [] }
    }
  }

  const items = async (
    workspace: Parameters<typeof opened>[0],
    names: Promise<Directory>,
    member: boolean
  ) => {
    const workspaceId = workspace.id
    const tasks = await opened(workspace, () => client().listTasks(workspaceId))
    recordOpenJobs(client(), workspaceId, tasks)
    let kept = settled.get(workspaceId)
    if (!kept) settled.set(workspaceId, (kept = new Map()))
    const signals = await readTaskSignals(client(), workspaceId, tasks, kept).catch(
      (error: unknown) => {
        if (signedOut(error)) throw error
        return new Map() as Awaited<ReturnType<typeof readTaskSignals>>
      }
    )
    const lead = (await names).agents.find((agent) => agent.isLead)
    const waiting = taskWaitingNotes(tasks, lead?.id, member ? 'owner_or_admin' : 'own_computer')
    return tasks
      .filter((task) => task.lifecycleState !== 'archived')
      .map((task) => {
        const channelId = task.job ? undefined : task.conversation.channelId
        const turn = channelId ? signals.get(channelId) : undefined
        const note = waiting.get(task.id)
        return taskOverviewItem(task, {
          ...(turn ? { turn } : {}),
          ...(note ? { note } : {}),
          now: now(),
        })
      })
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
              return lastItems.get(id) ?? []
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
      const shown = rows.filter((row) => row !== undefined)
      // Nothing answered at all: a failure to say so, not an empty list.
      if (shown.length > 0 && failed.length === shown.length && lastItems.size === 0)
        throw new Error('Tasks could not be read.')
      lastItems = next
      return { items: shown.flatMap(({ id }) => next.get(id) ?? []), workspaces: shown, failed }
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
      const item = taskOverviewItem(task)
      const known = items.some((entry) => entry.id === task.id)
      return {
        loading: false,
        data: {
          ...current.data,
          items: known
            ? items.map((entry) =>
                entry.id === task.id && entry.task.version <= task.version ? item : entry
              )
            : [...items, item],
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
  return () => (store.state().data?.items ?? []).some(({ status }) => status === 'needs_input')
}

/** The working and waiting tasks as one value, so an effect runs only when a count changed. */
export function taskCounts(): string | undefined {
  const items = store.state().data?.items
  if (!items) return undefined
  const count = (status: TaskOverviewItem['status']) =>
    items.filter((item) => item.status === status).length
  return `${count('working')} ${count('needs_input')}`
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
  /**
   * Runs a write that adds something. One that got no answer may have arrived, so sending the same
   * thing again keeps its id and the server adds it once.
   */
  const unanswered = new Map<string, Readonly<{ content: string; id: string }>>()
  const once = async <T>(what: string, content: string, write: (id: string) => Promise<T>) => {
    const last = unanswered.get(what)
    const id = last?.content === content ? last.id : newId()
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
      const { task } = await once('create', JSON.stringify([workspaceId, input]), (id) =>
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
      const over = ['completed', 'failed', 'cancelled', 'timed_out']
      const running = async () =>
        (
          await client().getChannelLeadTurns(task.workspaceId, channelId, { limit: 5 })
        ).leadTurns.filter(({ state }) => !over.includes(state))
      try {
        const turns = await running()
        if (!turns.length) return { stopped: true }
        const checks = new Set(task.followUps?.map(({ intentId }) => intentId))
        const turn =
          turns.length === 1 ? turns[0] : turns.find(({ intentId }) => checks.has(intentId))
        // Several run and none is known to be the task's: none is stopped in its place.
        if (!turn) return { stopped: false }
        try {
          await client().cancelLeadTurn(task.workspaceId, turn.intentId)
        } catch {
          // An agent can take longer to stop than its answer may take: the turn says it is stopping.
          const now = (await running()).find(({ intentId }) => intentId === turn.intentId)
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

/** `Octy · Acme`: whose task it is, with its workspace when the account has more than one. */
export function remoteTaskContext(
  item: TaskOverviewItem,
  workspaces: readonly RemoteTaskWorkspace[]
): string | undefined {
  const workspace = workspaces.find(({ id }) => id === item.task.workspaceId)
  const agent = workspace?.agents.find(({ id }) => id === item.task.agentId)
  return (
    [agent?.name, workspaces.length > 1 ? workspace?.name : undefined]
      .filter(Boolean)
      .join(' · ') || undefined
  )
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
