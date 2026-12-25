import { createEffect, createMemo, createSignal, onCleanup, Show, untrack } from 'solid-js'
import { Link, useNavigate } from '@tanstack/solid-router'
import { ApiClientError } from '@adea-ai/api-client'
import { AgentHqQueryProvider } from '@adea-ai/data/provider'
import { createAsyncResource } from '@adea-ai/state/async-resource'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { toast } from '@adea-ai/ui/components/ui/toast'
import { machineSelection } from '@adea-ai/workspace-ui/machine-selection'
import {
  TaskOverviewDetail,
  type TaskDetailPosition,
} from '@adea-ai/workspace-ui/task-overview-detail'
import type { TaskOverviewItem } from '@adea-ai/workspace-ui/task-overview-model'
import { TaskResults } from '@adea-ai/workspace-ui/task-results'

import { remoteClient } from '../../../lib/remote-client'
import { useRemoteUserId } from '../../../lib/remote-user'
import { remoteDevSessionHref } from '../../../lib/remote-dev-link'
import { connectRemoteWorkspace } from '../../../lib/remote-relay'
import { isOffline, reconnectCount } from '../../../lib/offline/status'
import { remoteTaskActions, type RemoteTaskWorkspace } from '../../../lib/remote-tasks'
import { useViewerOwnsWorkspace } from '../../../lib/workspace-owner'

type TaskPanelProps = Readonly<{
  item: TaskOverviewItem
  workspace: RemoteTaskWorkspace | undefined
  now: number
  position: TaskDetailPosition
  draft: string
  onDraft: (text: string) => void
  onBack: () => void
  /** A write was refused because the task had moved: read it again. */
  onStale: () => void
}>

/**
 * One task beside or over the list. Its workspace's machine is connected first: the steps, the
 * approvals and a reply all cross to it sealed, so nothing here can be decided from an old read.
 */
export function TaskPanel(props: TaskPanelProps) {
  return (
    <AgentHqQueryProvider worksOffline>
      <ConnectedTask {...props} />
    </AgentHqQueryProvider>
  )
}

function ConnectedTask(props: TaskPanelProps) {
  const client = remoteClient()
  const navigate = useNavigate()
  const workspaceId = () => props.item.task.workspaceId
  // A memo, so a new list alone does not connect again; the server coming back does.
  const connection = createMemo(
    () => props.workspace && `${props.workspace.id}:${reconnectCount()}`
  )
  const [access] = createAsyncResource(connection, () =>
    props.workspace
      ? connectRemoteWorkspace(props.workspace).catch(() => 'failed' as const)
      : Promise.resolve('no_machine' as const)
  )
  const userId = useRemoteUserId()
  const isOwner = useViewerOwnsWorkspace({ client, workspaceId, userId })

  let notice: number | undefined
  const dismiss = () => {
    if (notice !== undefined) toast.dismiss(notice)
    notice = undefined
  }
  // Only a task with a conversation has steps to follow or anyone to reply to.
  const following = createMemo(() =>
    props.item.channelId && props.item.status !== 'resolved' ? access() : undefined
  )
  createEffect(following, (state) => {
    dismiss()
    if (state === 'needs_approval')
      notice = toast.show({
        title: 'Approve this browser to follow and reply',
        tone: 'info',
        // It is the only way to ask from here, so it stays while the browser waits.
        persistent: true,
        action: () => (
          <Link to="/approvals" class="text-primary text-sm font-medium">
            Ask your devices
          </Link>
        ),
      })
    else if (state === 'no_machine')
      notice = toast.show({
        title: 'No machine is online, so live steps and replies wait for one',
        tone: 'info',
      })
    // Octy says once for every page that it is offline.
    else if (state === 'failed' && !isOffline())
      notice = toast.show({
        title: "Couldn't connect to a machine, so live steps and replies wait",
        tone: 'info',
      })
  })
  onCleanup(dismiss)

  // A task another device moved is refused by its version: the list reads it again before a retry.
  const fresh = async <T,>(write: Promise<T>): Promise<T> => {
    try {
      return await write
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 409) props.onStale()
      throw error
    }
  }
  // The page keeps the draft, since the panel closes with Back and Next.
  const [draft, setShownDraft] = createSignal(untrack(() => props.draft))
  const setDraft = (text: string) => {
    setShownDraft(text)
    props.onDraft(text)
  }
  const [sending, setSending] = createSignal(false)
  const sendReply = async ({ task }: TaskOverviewItem, text: string) => {
    const { onDraft } = props
    setSending(true)
    try {
      await remoteTaskActions.reply(task, text)
      setShownDraft('')
      onDraft('')
    } finally {
      setSending(false)
    }
  }
  const openSession = () => {
    const selection = machineSelection(workspaceId())
    const chosen = selection?.choice?.machine?.runtimeNodeId
    if (!chosen) return undefined
    return (sessionId: string, deviceId?: string) => {
      // The session stays on the machine that ran it, whichever one is chosen now.
      const ran = selection?.machines.find((machine) => machine.deviceId === deviceId)
      const node = ran?.runtimeNodeId ?? chosen
      void navigate({
        href: remoteDevSessionHref({
          workspaceId: workspaceId(),
          machineId: `account:${node}`,
          sessionId,
        }),
      })
    }
  }
  const projectName = () =>
    props.workspace?.projects.find(({ id }) => id === props.item.projectId)?.name

  return (
    <Show
      // Shown through a reconnect too, so a reply being typed keeps its place.
      when={access() !== undefined || !props.workspace}
      fallback={
        <div class="px-4 pt-safe">
          <LoadingSkeleton class="mt-16" label="Loading task" count={4} />
        </div>
      }
    >
      <TaskOverviewDetail
        client={client}
        workspaceId={workspaceId()}
        item={props.item}
        projectName={projectName()}
        now={props.now}
        position={props.position}
        isOwner={isOwner()}
        touch
        draft={draft()}
        onDraft={setDraft}
        sending={sending()}
        results={<TaskResults client={client} task={props.item.task} />}
        onBack={props.onBack}
        onComplete={({ task }) => fresh(remoteTaskActions.complete(task))}
        onReopen={({ task }) => fresh(remoteTaskActions.reopen(task))}
        onFollowUp={({ task }, command) => fresh(remoteTaskActions.followUp(task, command))}
        onCancel={async ({ task }) => {
          const { stopped } = await fresh(remoteTaskActions.cancel(task))
          if (!stopped)
            toast.show({
              title: 'Task cancelled. Its agent stops once its machine is back online',
              tone: 'info',
            })
        }}
        onReply={sendReply}
        onOpenConversation={(channelId) =>
          void navigate({
            to: '/agents/$workspaceId/$channelId',
            params: { workspaceId: workspaceId(), channelId },
          })
        }
        onOpenSession={openSession()}
      />
    </Show>
  )
}
