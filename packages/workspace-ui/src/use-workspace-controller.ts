import { createEffect, createMemo, createSignal } from 'solid-js'
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import type { ChannelSummary, TaskSummary } from '@adea-ai/types'
import {
  keptData,
  settledData,
  settledConversationPage,
  useAgentListQuery,
  useArchiveAgentMutation,
  useArchiveChannelMutation,
  useArchiveTaskMutation,
  useArtifactListQuery,
  useAssignAgentProjectMutation,
  useAssignTaskMutation,
  useCancelTaskMutation,
  useChangeAgentProfileMutation,
  useChannelListQuery,
  useCompleteTaskMutation,
  useCreateAgentMutation,
  useCreateDirectChannelMutation,
  useCreateDirectTopicMutation,
  useCreateGroupMutation,
  useCreateProjectMutation,
  useCreateTaskMutation,
  useUpdateTaskMutation,
  useMoveTaskProjectMutation,
  useMarkAllReadMutation,
  useMarkChannelReadMutation,
  useMarkThreadReadMutation,
  useQueueTaskMutation,
  useReadStateQuery,
  useReviewTaskMutation,
  useProjectListQuery,
  useSetTaskConversationMutation,
  useSetTaskDependenciesMutation,
  useStartTaskMutation,
  useTaskListQuery,
  useUpdateAgentPresentationMutation,
  useUpdateChannelMutation,
  useUpdateProjectMutation,
  useWorkspaceBootstrapQuery,
} from '@adea-ai/data'
import { useWorkspaceState, workspaceStore } from '@adea-ai/state'

import {
  projectWorkspaceNavigation,
  reconcileWorkspaceChannelSelection,
  stopRepliesIn,
  writeAtCurrentVersion,
} from './workspace-model'
import { useWorkspacePersistence } from './use-workspace-persistence'
import { createClientRequestId } from './request-id'
import { cancelTaskAndTurn } from './stop-cancelled-task'
import {
  captureWorkspaceSelectionAuthority,
  isWorkspaceSelectionAuthorityCurrent,
  setStoreSelection,
} from './workspace-selection-authority'

const taskInput = (task: TaskSummary, prefix: string) => command(prefix, task.version)

function command(prefix: string, expectedVersion?: number, key?: string) {
  const id = createClientRequestId()
  return {
    correlationId: `ui:${prefix}:${id}`,
    expectedVersion,
    idempotencyKey: `${prefix}:${key ?? id}`,
    requestId: id,
  }
}

const taskMutation = <T>(mutation: { mutateAsync: (input: T) => Promise<unknown> }, input: T) =>
  mutation.mutateAsync(input).then(() => undefined)

export function useWorkspaceController(providedClient?: AgentHqApiClient) {
  const apiClient = providedClient ?? createApiClient()
  const client = () => apiClient
  const persistenceReady = useWorkspacePersistence()
  const bootstrap = useWorkspaceBootstrapQuery(client())
  const selectedWorkspaceId = useWorkspaceState((state) => state.selectedWorkspaceId)
  const selectedChannelId = useWorkspaceState((state) => state.selectedChannelId)
  const bootstrapData = () => keptData(bootstrap)
  // Memoized so refetches whose active workspace record changed only identity keep the
  // workspace id stable and do not notify its many consumers.
  const activeWorkspace = createMemo(
    () =>
      bootstrapData()?.workspaces.find(({ id }) => id === selectedWorkspaceId()) ??
      bootstrapData()?.activeWorkspace ??
      undefined
  )
  const workspaceId = createMemo(() => activeWorkspace()?.id)
  const projects = useProjectListQuery(client(), workspaceId)
  const channels = useChannelListQuery(client(), workspaceId)
  const agents = useAgentListQuery(client(), workspaceId)
  const tasks = useTaskListQuery(client(), workspaceId)
  const artifacts = useArtifactListQuery(client(), workspaceId)
  const readState = useReadStateQuery(client(), workspaceId)
  const audienceEpoch = useWorkspaceState(
    (state) => state.conversationAudienceEpochs[workspaceId() ?? ''] ?? 0
  )
  const channelData = () => {
    const list = settledConversationPage(channels, audienceEpoch())
    return list?.conversationWorkspaceId === workspaceId() ? list : undefined
  }
  // One lookup per selection or channel-list change; every shell and conversation-surface
  // consumer reads this memo instead of scanning the whole channel list again.
  const selectedChannel = createMemo(() =>
    channelData()?.find(({ id }) => id === selectedChannelId())
  )
  const selectionAuthority = () => captureWorkspaceSelectionAuthority(workspaceId())
  const currentSelectionAuthority = (authority: ReturnType<typeof selectionAuthority>) =>
    isWorkspaceSelectionAuthorityCurrent(authority, workspaceId())
  const navigation = createMemo(() =>
    projectWorkspaceNavigation(keptData(projects) ?? [], channelData() ?? [])
  )
  const createProject = useCreateProjectMutation(client(), () => workspaceId() ?? '')
  const createDirect = useCreateDirectChannelMutation(client(), () => workspaceId() ?? '')
  const createDirectTopic = useCreateDirectTopicMutation(client(), () => workspaceId() ?? '')
  const createGroup = useCreateGroupMutation(client(), () => workspaceId() ?? '')
  const createAgent = useCreateAgentMutation(client(), () => workspaceId() ?? '')
  const archiveAgent = useArchiveAgentMutation(client(), () => workspaceId() ?? '')
  const assignAgentProject = useAssignAgentProjectMutation(client(), () => workspaceId() ?? '')
  const changeAgentProfile = useChangeAgentProfileMutation(client(), () => workspaceId() ?? '')
  const updateAgentPresentation = useUpdateAgentPresentationMutation(
    client(),
    () => workspaceId() ?? ''
  )
  const createTask = useCreateTaskMutation(client(), () => workspaceId() ?? '')
  const updateTask = useUpdateTaskMutation(client(), () => workspaceId() ?? '')
  const assignTask = useAssignTaskMutation(client(), () => workspaceId() ?? '')
  const moveTask = useMoveTaskProjectMutation(client(), () => workspaceId() ?? '')
  const dependencies = useSetTaskDependenciesMutation(client(), () => workspaceId() ?? '')
  const queueTask = useQueueTaskMutation(client(), () => workspaceId() ?? '')
  const startTask = useStartTaskMutation(client(), () => workspaceId() ?? '')
  const completeTask = useCompleteTaskMutation(client(), () => workspaceId() ?? '')
  const reviewTask = useReviewTaskMutation(client(), () => workspaceId() ?? '')
  const cancelTask = useCancelTaskMutation(client(), () => workspaceId() ?? '')
  const archiveTask = useArchiveTaskMutation(client(), () => workspaceId() ?? '')
  const taskConversation = useSetTaskConversationMutation(client(), () => workspaceId() ?? '')
  const markAllRead = useMarkAllReadMutation(client(), () => workspaceId() ?? '')
  const markChannelRead = useMarkChannelReadMutation(client(), () => workspaceId() ?? '')
  const markThreadRead = useMarkThreadReadMutation(client(), () => workspaceId() ?? '')
  const updateProject = useUpdateProjectMutation(client(), () => workspaceId() ?? '')
  const updateChannel = useUpdateChannelMutation(client(), () => workspaceId() ?? '')
  const archiveChannel = useArchiveChannelMutation(client(), () => workspaceId() ?? '')

  // Falls back to the bootstrap's active workspace once persistence is ready and the selected
  // one is not in the list. `undefined` means nothing to select.
  createEffect(
    () => {
      const data = bootstrapData()
      if (!persistenceReady() || !data || activeWorkspace()) return undefined
      return data.activeWorkspace?.id ?? null
    },
    (fallbackId) => {
      if (fallbackId !== undefined) workspaceStore.getState().setSelectedWorkspaceId(fallbackId)
    }
  )

  let explicitSelection: string | null = null
  // The conversation the person last opened (sidebar, search, link, task, Agent card, new
  // conversation). Unlike `explicitSelection` it outlives the list refresh, so Agent view can tell
  // a conversation the person chose from one the fallback below picked on its own.
  const [openedChannel, setOpenedChannel] = createSignal<
    Readonly<{ channelId: string; workspaceId: string | undefined }> | undefined
  >(undefined)
  // The authority an explicit selection was made under. Captured by the effect and by
  // `selectChannel`, never during setup: the authority reads the bootstrap query, and an
  // async read in setup (even untracked) re-runs whatever scope instantiated the controller
  // once the query settles, which would replace this controller and its explicit selection.
  let selectionScope: ReturnType<typeof selectionAuthority> | undefined
  // The decision is made in the compute, from what it reads, so a change inside the channel list
  // or the navigation reaches it as well as a new list. `explicitSelection` and `selectionScope`
  // are this controller's own bookkeeping (plain values the apply and `selectChannel` keep).
  createEffect(
    () => {
      const authority = selectionAuthority()
      // The same test as `currentSelectionAuthority(selectionScope)`, against the authority read
      // here: a new workspace or audience drops the explicit selection made under the old one.
      const rescoped =
        selectionScope !== undefined &&
        (authority.workspaceId !== selectionScope.workspaceId ||
          authority.epoch !== selectionScope.epoch)
      const selected = selectedChannelId()
      const decision = reconcileWorkspaceChannelSelection({
        channels: channelData(),
        explicitSelection: rescoped ? null : explicitSelection,
        navigation: navigation(),
        selectedChannelId: selected,
      })
      return { authority, rescoped, decision, selected }
    },
    ({ authority, rescoped, decision, selected }) => {
      if (!selectionScope || rescoped) {
        if (rescoped) explicitSelection = null
        selectionScope = authority
      }
      if (decision.action === 'preserve') {
        if (decision.clearExplicitSelection) explicitSelection = null
        return
      }
      // A deep link or another explicit selection can queue a store write in this same flush
      // after the fallback was computed. A fallback must not overwrite that newer selection.
      if (workspaceStore.snapshot().selectedChannelId !== selected) return
      if (decision.action === 'clear') {
        setStoreSelection(null, null)
        return
      }
      if (decision.action !== 'select') return
      setStoreSelection(decision.projectId, decision.channelId)
    }
  )

  const selectWorkspace = (nextWorkspaceId: string) => {
    const nextWorkspace = bootstrapData()?.workspaces.find(({ id }) => id === nextWorkspaceId)
    if (!nextWorkspace || nextWorkspace.id === activeWorkspace()?.id) return
    // The scene is a router fact (reconciled by WorkspaceNavigation); the
    // store reset here covers only the workspace's own context.
    workspaceStore.getState().switchWorkspace(nextWorkspace.id)
  }
  const selectChannel = (channelId: string, projectId?: string) => {
    explicitSelection = channelId
    selectionScope = selectionAuthority()
    setOpenedChannel({ channelId, workspaceId: workspaceId() })
    workspaceStore.getState().setSelectedProjectId(projectId ?? null)
    workspaceStore.getState().setSelectedChannelId(channelId)
  }

  const currentChannel = (channel: ChannelSummary) => () =>
    client()
      .getChannel(channel.workspaceId, channel.id)
      .then((current) => current.channel)

  return {
    get activeWorkspace() {
      return activeWorkspace()
    },
    get agents() {
      return keptData(agents) ?? []
    },
    /** The first read of the Agents has not answered yet, retries included. */
    get agentsLoading() {
      return agents.isPending
    },
    get artifacts() {
      return keptData(artifacts) ?? []
    },
    agentActions: {
      archive: (agentId: string) => archiveAgent.mutateAsync(agentId).then(() => undefined),
      assignProject: (agentId: string, projectId: string | null, expectedRevision: number) =>
        assignAgentProject
          .mutateAsync({ agentId, expectedRevision, projectId })
          .then((result) => result.agent),
      profile: (
        agentId: string,
        profile: Parameters<typeof changeAgentProfile.mutateAsync>[0]['profile']
      ) => changeAgentProfile.mutateAsync({ agentId, profile }).then((result) => result.agent),
      presentation: (
        agentId: string,
        presentation: Parameters<typeof updateAgentPresentation.mutateAsync>[0]['presentation']
      ) =>
        updateAgentPresentation
          .mutateAsync({ agentId, presentation })
          .then((result) => result.agent),
    },
    get agentBusy() {
      return [archiveAgent, assignAgentProject, changeAgentProfile, updateAgentPresentation].some(
        ({ isPending }) => isPending
      )
    },
    bootstrap,
    /** The workspace cannot be shown: its bootstrap failed and no earlier answer is kept. */
    get bootstrapFailed() {
      return bootstrap.isError && bootstrapData() === undefined
    },
    get channels() {
      return channelData() ?? []
    },
    /** Whether the conversation list has loaded for this workspace. */
    get channelsLoaded() {
      return channelData() !== undefined
    },
    /** Whether the conversation list is on its first read for this workspace. */
    get channelsLoading() {
      return channels.isPending
    },
    /**
     * The conversation list once it has loaded: the shown one, or the read in flight. Nothing when
     * that read failed or the workspace changed meanwhile.
     */
    loadedChannels: async (): Promise<readonly ChannelSummary[] | undefined> => {
      const shown = channelData()
      if (shown) return shown
      const authority = selectionAuthority()
      const read = await channels.refetch({ cancelRefetch: false })
      return currentSelectionAuthority(authority) ? settledData(read) : undefined
    },
    /** When the conversation list was last read. */
    get channelsReadAt() {
      return channels.dataUpdatedAt
    },
    /**
     * Reads the conversation list again. Nothing when that read failed, or the workspace or who is
     * in it changed meanwhile.
     */
    rereadChannels: async (): Promise<readonly ChannelSummary[] | undefined> => {
      const authority = selectionAuthority()
      const read = await channels.refetch()
      return read.isSuccess && currentSelectionAuthority(authority) ? settledData(read) : undefined
    },
    client: client(),
    createAgent: (input: Parameters<typeof createAgent.mutateAsync>[0]) =>
      createAgent.mutateAsync(input).then((response) => response.agent),
    get createAgentBusy() {
      return createAgent.isPending
    },
    createProject: async (input: Readonly<{ iconKey: string; name: string }>) => {
      const authority = selectionAuthority()
      const result = await createProject.mutateAsync(input)
      if (!currentSelectionAuthority(authority)) return
      const refreshedChannels = await channels.refetch()
      if (!currentSelectionAuthority(authority)) return
      const primaryChannel = settledData(refreshedChannels)?.find(
        (channel) =>
          channel.kind === 'project' &&
          channel.projectId === result.project.id &&
          channel.isPrimaryProjectChannel
      )
      if (primaryChannel) selectChannel(primaryChannel.id, result.project.id)
      else workspaceStore.getState().setSelectedProjectId(result.project.id)
    },
    get createProjectBusy() {
      return createProject.isPending
    },
    /**
     * Refetches the channel list after a create-project flow that bypassed
     * this controller (the Dev Runtime's detailed dialog): the cloud create
     * invalidates the project list through the shared query cache, but the
     * new project's primary channel only appears through this refetch.
     */
    refreshAfterProjectCreate: async () => {
      await channels.refetch()
    },
    /**
     * Refetches the roster's agent list after a write that bypassed the agent
     * mutations (the workspace lead's provisioning), so the new row reaches the
     * roster and every consumer of the list without a reload.
     */
    refreshAgents: async () => {
      await agents.refetch()
    },
    projectActions: {
      update: (projectId: string, update: Readonly<{ iconKey?: string; name?: string }>) =>
        updateProject.mutateAsync({ projectId, update }).then(() => undefined),
    },
    get projectBusy() {
      return updateProject.isPending
    },
    channelActions: {
      archive: async (channel: ChannelSummary) => {
        await stopRepliesIn(client(), channel)
        await writeAtCurrentVersion(
          channel,
          currentChannel(channel),
          (expectedVersion) =>
            // Its Undo window can end after a switch: the delete still belongs to its own workspace.
            channel.workspaceId === workspaceId()
              ? archiveChannel.mutateAsync({ channelId: channel.id, expectedVersion })
              : client().archiveChannel(channel.workspaceId, channel.id, expectedVersion),
          ({ lifecycleState }) => lifecycleState === 'archived'
        )
      },
      rename: (channel: ChannelSummary, title: string) =>
        writeAtCurrentVersion(channel, currentChannel(channel), (expectedVersion) =>
          channel.workspaceId === workspaceId()
            ? updateChannel.mutateAsync({
                channelId: channel.id,
                expectedVersion,
                update: { title },
              })
            : client().updateChannel(channel.workspaceId, channel.id, { title }, expectedVersion)
        ),
    },
    get channelBusy() {
      return updateChannel.isPending || archiveChannel.isPending
    },
    navigation,
    /** The conversation the person opened in the current workspace, if any. */
    get openedChannelId() {
      const opened = openedChannel()
      return opened && opened.workspaceId === workspaceId() ? opened.channelId : null
    },
    get readState() {
      return keptData(readState)?.readState ?? []
    },
    readStateActions: {
      markAllRead: () => markAllRead.mutateAsync().then(() => undefined),
      markChannel: (input: Parameters<typeof markChannelRead.mutateAsync>[0]) =>
        markChannelRead.mutateAsync(input).then(() => undefined),
      markThread: (input: Parameters<typeof markThreadRead.mutateAsync>[0]) =>
        markThreadRead.mutateAsync(input).then(() => undefined),
    },
    openAgentConversation: async (agentId: string) => {
      const authority = selectionAuthority()
      const result = await createDirect.mutateAsync(agentId)
      if (currentSelectionAuthority(authority)) selectChannel(result.channel.id)
    },
    /**
     * A fresh topic with the same Agent. Each call commits a distinct
     * conversation; only a retry of this call (same request id) deduplicates.
     * Resolves with the conversation, or nothing when the workspace changed while
     * it was created. It is selected unless `open`, read once it exists, says the
     * person has gone elsewhere meanwhile.
     */
    startAgentTopic: async (
      agentId: string,
      topic: Readonly<{ requestId: string; title: string; projectId?: string }>,
      open: () => boolean = () => true
    ) => {
      const authority = selectionAuthority()
      const result = await createDirectTopic.mutateAsync({
        agentId,
        idempotencyKey: topic.requestId,
        ...(topic.projectId ? { projectId: topic.projectId } : {}),
        title: topic.title,
      })
      if (!currentSelectionAuthority(authority)) return undefined
      if (open()) selectChannel(result.channel.id)
      return result.channel
    },
    /**
     * A new group with several of the workspace's own Agents or with coworkers (#388). Only a retry
     * of this call (same request id) deduplicates. Resolves with the selected group, or nothing when
     * the workspace changed while it was created.
     */
    startGroup: async (
      agentIds: readonly string[],
      group: Readonly<{
        projectId?: string
        requestId: string
        title: string
        userIds?: readonly string[]
      }>
    ) => {
      const authority = selectionAuthority()
      const home = workspaceId() ?? ''
      const result = await createGroup.mutateAsync({
        idempotencyKey: group.requestId,
        ...(group.projectId ? { projectId: group.projectId } : {}),
        selection: {
          humans: group.userIds ?? [],
          agents: agentIds.map((agentId) => ({ agentId, workspaceId: home })),
        },
        title: group.title,
      })
      if (!currentSelectionAuthority(authority)) return undefined
      selectChannel(result.channel.id)
      return result.channel
    },
    get persistenceReady() {
      return persistenceReady()
    },
    get projects() {
      return keptData(projects) ?? []
    },
    selectChannel,
    selectWorkspace,
    get selectedChannel() {
      return selectedChannel()
    },
    taskActions: {
      archive: (task: TaskSummary) =>
        taskMutation(archiveTask, { command: taskInput(task, 'archive'), taskId: task.id }),
      assign: (task: TaskSummary, agentId: string | null) =>
        taskMutation(assignTask, { agentId, command: taskInput(task, 'assign'), taskId: task.id }),
      cancel: (task: TaskSummary) =>
        cancelTaskAndTurn(client(), task, () =>
          taskMutation(cancelTask, { command: taskInput(task, 'cancel'), taskId: task.id })
        ),
      create: (
        task: Readonly<{
          kind?: TaskSummary['kind']
          objective: string
          priority: TaskSummary['priority']
          projectId?: string
          title: string
        }>,
        requestKey: string
      ) =>
        taskMutation(createTask, {
          command: command('create-task', undefined, requestKey),
          task,
        }),
      update: (
        task: TaskSummary,
        update: Readonly<{
          kind?: TaskSummary['kind']
          objective?: string
          priority?: TaskSummary['priority']
          title?: string
        }>
      ) =>
        taskMutation(updateTask, {
          command: taskInput(task, 'update'),
          taskId: task.id,
          update,
        }),
      dependencies: (task: TaskSummary, dependencyIds: readonly string[]) =>
        taskMutation(dependencies, {
          command: taskInput(task, 'dependencies'),
          dependencyIds,
          taskId: task.id,
        }),
      moveProject: (task: TaskSummary, projectId: string | null) =>
        taskMutation(moveTask, {
          command: taskInput(task, 'move-project'),
          projectId,
          taskId: task.id,
        }),
      openConversation: async (task: TaskSummary) => {
        const authority = selectionAuthority()
        let channelId = task.conversation.channelId
        if (!channelId && task.projectId)
          channelId = navigation().projects.find(
            ({ project }) => project.id === task.projectId
          )?.selectionChannelId
        if (!channelId) throw new Error('Task conversation unavailable')
        if (!task.conversation.channelId)
          await taskConversation.mutateAsync({
            command: taskInput(task, 'conversation'),
            conversation: { channelId },
            taskId: task.id,
          })
        if (currentSelectionAuthority(authority)) selectChannel(channelId, task.projectId)
      },
      queue: (task: TaskSummary) =>
        taskMutation(queueTask, { command: taskInput(task, 'queue'), taskId: task.id }),
      review: (task: TaskSummary) =>
        taskMutation(reviewTask, { command: taskInput(task, 'review'), taskId: task.id }),
      start: (task: TaskSummary) =>
        taskMutation(startTask, { command: taskInput(task, 'start'), taskId: task.id }),
      complete: (task: TaskSummary) =>
        taskMutation(completeTask, { command: taskInput(task, 'complete'), taskId: task.id }),
    },
    get taskBusy() {
      return [
        archiveTask,
        assignTask,
        cancelTask,
        completeTask,
        createTask,
        dependencies,
        moveTask,
        queueTask,
        reviewTask,
        startTask,
        taskConversation,
        updateTask,
      ].some(({ isPending }) => isPending)
    },
    get tasks() {
      return keptData(tasks) ?? []
    },
    get tasksLoaded() {
      return tasks.isSuccess
    },
    refreshTasks: () => void tasks.refetch(),
    refreshChannels: () => void channels.refetch(),
    get workspaceId() {
      return workspaceId()
    },
    workspaceQueries: [projects, channels, agents, tasks, artifacts, readState],
  }
}
