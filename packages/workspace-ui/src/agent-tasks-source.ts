import type { AgentHqApiClient } from '@adea-ai/api-client'
import {
  channelQueryKeys,
  messageQueryKeys,
  settledData,
  useCancelTaskMutation,
  useCompleteTaskMutation,
  useCreateTaskMutation,
  useProjectListQuery,
  useQueueTaskMutation,
  useReviewTaskMutation,
  useSetTaskFollowUpMutation,
  useTaskListQuery,
} from '@adea-ai/data'
import type { TaskSummary } from '@adea-ai/types'
import { useQueryClient } from '@tanstack/solid-query'
import { createMemo } from 'solid-js'

import type { AgentTasksSource } from './agent-tasks'
import { createComposerSubmissionIdentity } from './composer-submission-identity'
import { shortTitle } from './new-conversation-model'
import { createClientRequestId } from './request-id'
import { cancelTaskAndTurn } from './stop-cancelled-task'
import { taskReopenTarget } from './task-reopen'
import { taskRunNote } from './task-run-notes'

function command(prefix: string, expectedVersion?: number) {
  const id = createClientRequestId()
  return {
    correlationId: `ui:tasks:${prefix}:${id}`,
    expectedVersion,
    idempotencyKey: `tasks:${prefix}:${id}`,
    requestId: id,
  }
}

/**
 * The Tasks sidebar's data: the workspace's task records from the shared task cache (the board
 * and Home read the same one, so a change in one shows in all three), its projects, and the
 * writes the sidebar makes. Reads run only while `open` says the sidebar is showing.
 */
export function useAgentTasksSource(
  client: AgentHqApiClient,
  workspaceId: () => string | undefined,
  open: () => boolean = () => true,
  tasksReadOnly: () => boolean | undefined = () => undefined
): AgentTasksSource {
  const readWorkspace = () => (open() ? workspaceId() : undefined)
  const tasks = useTaskListQuery(client, readWorkspace)
  const projects = useProjectListQuery(client, readWorkspace)
  const queryClient = useQueryClient()
  const writeWorkspace = () => workspaceId() ?? ''
  const createTask = useCreateTaskMutation(client, writeWorkspace)
  const queueTask = useQueueTaskMutation(client, writeWorkspace)
  const completeTask = useCompleteTaskMutation(client, writeWorkspace)
  const cancelTask = useCancelTaskMutation(client, writeWorkspace)
  const reviewTask = useReviewTaskMutation(client, writeWorkspace)
  const followUp = useSetTaskFollowUpMutation(client, writeWorkspace)
  // A reply whose answer was lost keeps its key, so trying it again cannot start a second turn.
  const replies = createComposerSubmissionIdentity(() => `tasks:reply:${createClientRequestId()}`)
  const list = createMemo(() => settledData(tasks))
  const projectRows = createMemo(
    () =>
      settledData(projects)?.map(({ id, name, tasksReadOnly: readOnly }) => ({
        id,
        name,
        ...(readOnly ? { tasksReadOnly: readOnly } : {}),
      })) ?? []
  )
  // The Add that has not finished: a retry of the same one repeats its commands, so a task that
  // was created but not queued (or whose answer was lost) is not created again.
  let unfinished:
    | {
        key: string
        create: ReturnType<typeof command>
        queue?: ReturnType<typeof command>
      }
    | undefined
  return {
    state: () => {
      if (list()) return 'ready'
      if (tasks.isError) return 'unavailable'
      return 'loading'
    },
    list,
    note: taskRunNote,
    refresh: () => void tasks.refetch(),
    projects: projectRows,
    tasksReadOnly,
    create: async ({ title, projectId }) => {
      const key = JSON.stringify([workspaceId(), title, projectId])
      const attempt =
        unfinished?.key === key ? unfinished : (unfinished = { key, create: command('create') })
      const created = await createTask.mutateAsync({
        command: attempt.create,
        // A long request keeps every word as the objective, which the agent is given.
        task: {
          title: shortTitle(title),
          objective: title,
          priority: 'normal',
          ...(projectId ? { projectId } : {}),
        },
      })
      // The board, or this Add's own lost queue, may have moved it on since.
      const task: TaskSummary =
        list()?.find((entry) => entry.id === created.task.id) ?? created.task
      if (task.lifecycleState === 'created') {
        attempt.queue ??= command('queue', task.version)
        await queueTask.mutateAsync({ command: attempt.queue, taskId: task.id })
      }
      if (unfinished === attempt) unfinished = undefined
    },
    complete: (task) =>
      completeTask.mutateAsync({ command: command('complete', task.version), taskId: task.id }),
    cancel: (task) =>
      cancelTaskAndTurn(client, task, () =>
        cancelTask.mutateAsync({ command: command('cancel', task.version), taskId: task.id })
      ),
    reopen: (task) => {
      const target = taskReopenTarget(task)
      if (!target) return Promise.reject(new Error('This task can’t be reopened.'))
      const input = { command: command('reopen', task.version), taskId: task.id }
      return target === 'queued' ? queueTask.mutateAsync(input) : reviewTask.mutateAsync(input)
    },
    followUp: (task, input) =>
      followUp.mutateAsync({
        command: command('follow-up', task.version),
        followUp: input,
        taskId: task.id,
      }),
    reply: async (task, text) => {
      const ws = workspaceId()
      const channelId = task.conversation?.channelId
      if (!ws || !channelId) throw new Error('This task has no conversation to reply in.')
      await client.createMessage(ws, channelId, {
        bodyText: text,
        idempotencyKey: replies.key({ channelId, bodyText: text, artifactIds: [], mentions: [] }),
        leadTurn: true,
        mentions: [],
      })
      replies.reset(channelId)
      // The conversation may be open beside the panel; signed out, no event tells it.
      void queryClient.invalidateQueries({ queryKey: messageQueryKeys.all(ws, channelId) })
      void queryClient.invalidateQueries({ queryKey: channelQueryKeys.activity(ws) })
    },
  }
}
