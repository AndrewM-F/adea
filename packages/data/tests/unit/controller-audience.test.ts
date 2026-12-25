import { afterEach, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { ChannelSummary } from '@adea-ai/types'
import { channelQueryKeys, channelQueryOptions, workspaceQueryKeys } from '@adea-ai/data'
import { workspaceStore } from '@adea-ai/state'
import { QueryClient, QueryClientProvider } from '@tanstack/solid-query'
import { createComponent, createEffect, createRoot, flush } from 'solid-js'
import { isServer } from '@solidjs/web'
import { useWorkspaceController } from '../../../workspace-ui/src/use-workspace-controller'

const tick = () => new Promise<void>((done) => setTimeout(done, 0))
const workspaceId = 'controller-workspace'
const channel = (id: string): ChannelSummary => ({
  id,
  workspaceId,
  kind: 'direct_agent',
  title: id,
  agentId: 'agent',
  lifecycleState: 'active',
  visibility: 'participants',
  participants: [],
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  sortOrder: 0,
  version: 1,
  isPrimaryProjectChannel: false,
})

const refuse = (status: number) => async () => {
  throw Object.assign(new Error('Workspace unavailable'), { status })
}

function mount(
  initialChannels: readonly ChannelSummary[],
  overrides: Partial<Record<keyof AgentHqApiClient, unknown>> = {}
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity } },
  })
  let rows = initialChannels
  let denied = false
  let complete!: (value: { channel: ChannelSummary }) => void
  const api = {
    listChannels: async () => {
      if (denied) throw new Error('Audience denied')
      return rows
    },
    listProjects: async () => [],
    listAgents: async () => [],
    listTasks: async () => [],
    listArtifacts: async () => [],
    listArtifactsPage: async () => ({ artifacts: [] }),
    getReadState: async () => ({ readState: [] }),
    createGroupChannel: () =>
      new Promise((resolve) => {
        complete = resolve
      }),
    createDirectAgentChannel: () =>
      new Promise((resolve) => {
        complete = resolve
      }),
    ...overrides,
  } as unknown as AgentHqApiClient
  const workspace = { id: workspaceId }
  client.setQueryData(workspaceQueryKeys.bootstrap, {
    workspaces: [workspace, { id: 'other' }],
    activeWorkspace: workspace,
  })
  workspaceStore.setState({
    selectedWorkspaceId: workspaceId,
    selectedChannelId: null,
    conversationAudienceEpochs: { [workspaceId]: 0 },
  })
  let controller!: ReturnType<typeof useWorkspaceController>
  const dispose = createRoot((cleanup) => {
    const view = createComponent(QueryClientProvider, {
      client,
      // A component, as in the app: its setup runs once, untracked.
      get children() {
        return createComponent(() => {
          controller = useWorkspaceController(api)
          return null
        }, {})
      },
    })
    // A provider's children are built when its output is read, and live while it is observed:
    // this effect stands in for the insert that would show them.
    createEffect(
      () => (typeof view === 'function' ? (view as () => unknown)() : view),
      () => undefined
    )
    return cleanup
  })
  return {
    controller,
    client,
    complete: (value: ChannelSummary) => complete({ channel: value }),
    deny: () => {
      denied = true
    },
    setRows: (value: readonly ChannelSummary[]) => {
      rows = value
    },
    close: () => {
      dispose()
      client.clear()
    },
  }
}

if (isServer) {
  test('controller audience regressions run with browser Solid', () => {
    const child = spawnSync(
      process.execPath,
      [
        '--conditions=browser',
        '--conditions=development',
        'test',
        '--preload',
        '@adea-ai/ui/testing/solid-transform',
        fileURLToPath(import.meta.url),
      ],
      { encoding: 'utf8', timeout: 10000 }
    )
    expect(child.error).toBeUndefined()
    expect(child.status, `${child.stdout}${child.stderr}`).toBe(0)
    expect(`${child.stdout}${child.stderr}`).toContain('0 fail')
  }, 12000)
} else {
  const previousState = {
    ...workspaceStore.getState(),
    conversationAudienceEpochs: { ...workspaceStore.getState().conversationAudienceEpochs },
  }
  afterEach(() => workspaceStore.setState(previousState, true))

  test('retained successful list cannot reselect a revoked sole fallback; empty refresh stays clear', async () => {
    const mounted = mount([channel('revoked')])
    try {
      await tick()
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBe('revoked')
      mounted.setRows([])
      mounted.client
        .getQueryCache()
        .find({ queryKey: channelQueryKeys.list(workspaceId) })!
        .setState({ data: undefined, status: 'pending', fetchStatus: 'idle' })
      workspaceStore.getState().invalidateConversationAudience(workspaceId)
      // Store writes land at the flush; the selection clears in that same flush.
      flush()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
      expect(mounted.controller.channels).toEqual([])
      mounted.setRows([])
      await mounted.client.refetchQueries({ queryKey: channelQueryKeys.list(workspaceId) })
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
      mounted.setRows([channel('authorized')])
      await mounted.client.refetchQueries({ queryKey: channelQueryKeys.list(workspaceId) })
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBe('authorized')
    } finally {
      mounted.close()
    }
  })

  test('denied refresh cannot restore the revoked selected channel', async () => {
    const mounted = mount([channel('revoked')])
    try {
      await tick()
      await tick()
      mounted.deny()
      workspaceStore.getState().invalidateConversationAudience(workspaceId)
      await mounted.client.refetchQueries({ queryKey: channelQueryKeys.list(workspaceId) })
      await tick()
      expect(mounted.controller.channels).toEqual([])
      expect(mounted.controller.selectedChannel).toBeUndefined()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
    } finally {
      mounted.close()
    }
  })

  test('workspace switch cannot use the retained previous workspace list at the same epoch', async () => {
    const mounted = mount([channel('old-workspace')])
    try {
      await tick()
      await tick()
      mounted.setRows([])
      mounted.controller.selectWorkspace('other')
      flush()
      expect(mounted.controller.channels).toEqual([])
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
      await tick()
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
    } finally {
      mounted.close()
    }
  })

  test('settled empty list clears a stale selection without using pending data', async () => {
    const mounted = mount([channel('removed')])
    try {
      await tick()
      await tick()
      mounted.setRows([])
      await mounted.client.refetchQueries({ queryKey: channelQueryKeys.list(workspaceId) })
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
    } finally {
      mounted.close()
    }
  })

  test('channel fetch retains its original epoch across an audience change', async () => {
    workspaceStore.setState({ conversationAudienceEpochs: { [workspaceId]: 0 } })
    let complete!: (rows: readonly ChannelSummary[]) => void
    const api = {
      listChannels: () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    } as unknown as AgentHqApiClient
    const pending = channelQueryOptions.list(api, workspaceId).queryFn()
    workspaceStore.getState().invalidateConversationAudience(workspaceId)
    complete([channel('old-response')])
    expect((await pending).conversationAudienceEpoch).toBe(0)
  })

  test('late direct result cannot select after audience invalidation', async () => {
    const mounted = mount([])
    try {
      await tick()
      await tick()
      const pending = mounted.controller.openAgentConversation('agent')
      await tick()
      workspaceStore.getState().invalidateConversationAudience(workspaceId)
      mounted.complete(channel('late-revoked'))
      await pending
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
    } finally {
      mounted.close()
    }
  })

  test('same audience direct result selects and keeps its open thread on refresh', async () => {
    const mounted = mount([])
    try {
      await tick()
      await tick()
      const pending = mounted.controller.openAgentConversation('agent')
      await tick()
      mounted.complete(channel('new-topic'))
      await pending
      flush()
      expect(workspaceStore.getState().selectedChannelId).toBe('new-topic')
      workspaceStore.setState({ threadRootMessageId: 'thread' })
      mounted.setRows([channel('new-topic')])
      await mounted.client.refetchQueries({ queryKey: channelQueryKeys.list(workspaceId) })
      await tick()
      expect(workspaceStore.getState().threadRootMessageId).toBe('thread')
    } finally {
      mounted.close()
    }
  })

  test('late direct result cannot select in another workspace', async () => {
    const mounted = mount([])
    try {
      await tick()
      await tick()
      const pending = mounted.controller.openAgentConversation('agent')
      await tick()
      mounted.controller.selectWorkspace('other')
      await tick()
      mounted.complete(channel('old-workspace-topic'))
      await pending
      await tick()
      expect(workspaceStore.getState().selectedChannelId).toBeNull()
    } finally {
      mounted.close()
    }
  })

  test('a delete or rename sent after a workspace switch goes to the conversation’s own workspace', async () => {
    const sent: string[] = []
    const record = (verb: string) => async (workspace: string, id: string) => {
      sent.push(`${verb} ${workspace}/${id}`)
      return { channel: channel(id) }
    }
    const mounted = mount([channel('topic')], {
      archiveChannel: record('archive'),
      updateChannel: record('rename'),
    })
    try {
      await tick()
      await tick()
      const topic = mounted.controller.channels[0]!
      mounted.controller.selectWorkspace('other')
      await tick()
      await mounted.controller.channelActions.archive(topic)
      await mounted.controller.channelActions.rename(topic, 'New name')
      expect(sent).toEqual([`archive ${workspaceId}/topic`, `rename ${workspaceId}/topic`])
    } finally {
      mounted.close()
    }
  })

  test('a rename from a row that is behind is saved at the conversation’s current version', async () => {
    const current = { ...channel('topic'), version: 4 }
    const mounted = mount([channel('topic')], {
      getChannel: async () => ({ channel: current }),
      updateChannel: async (
        _workspace: string,
        _id: string,
        update: Readonly<{ title: string }>,
        version: number
      ) => {
        if (version !== current.version)
          throw Object.assign(new Error('Channel version conflict'), { status: 409 })
        return { channel: { ...current, title: update.title, version: 5 } }
      },
    })
    try {
      await tick()
      await tick()
      await mounted.controller.channelActions.rename(mounted.controller.channels[0]!, 'New name')
    } finally {
      mounted.close()
    }
  })

  test('deleting a conversation another window already deleted is done, not failed', async () => {
    let read: () => Promise<unknown> = refuse(404)
    const mounted = mount([channel('topic')], {
      // As the server answers both once a conversation is archived.
      archiveChannel: refuse(404),
      getChannel: () => read(),
    })
    const remove = () =>
      mounted.controller.channelActions.archive(mounted.controller.channels[0]!).then(
        () => 'deleted',
        () => 'failed'
      )
    try {
      await tick()
      await tick()
      expect(await remove()).toBe('deleted')
      // Still there, or not known to be gone: the delete did fail.
      read = async () => ({ channel: channel('topic') })
      expect(await remove()).toBe('failed')
      read = refuse(503)
      expect(await remove()).toBe('failed')
    } finally {
      mounted.close()
    }
  })

  test('a started conversation is listed even when the list read after it fails', async () => {
    const mounted = mount([channel('older')], {
      createDirectAgentTopic: async () => ({ channel: channel('started') }),
    })
    try {
      await tick()
      await tick()
      mounted.deny()
      const started = await mounted.controller.startAgentTopic('agent', {
        requestId: 'topic:1',
        title: 'started',
      })
      await tick()
      expect(started?.id).toBe('started')
      expect(mounted.controller.selectedChannel?.id).toBe('started')
      expect(mounted.controller.channels.map(({ id }) => id)).toEqual(['older', 'started'])
    } finally {
      mounted.close()
    }
  })

  test('a background refresh that fails keeps the conversations, Agents and unread marks on screen', async () => {
    let failing = false
    const read =
      <T>(value: T) =>
      async () => {
        if (failing) throw new Error('Temporarily unavailable')
        return value
      }
    const mounted = mount([channel('open')], {
      listAgents: read([{ id: 'agent', name: 'Octy' }]),
      getReadState: read({ readState: [{ channelId: 'open', unread: true }] }),
    })
    try {
      await tick()
      await tick()
      const shown = () => ({
        channels: mounted.controller.channels.map(({ id }) => id),
        selected: mounted.controller.selectedChannel?.id,
        agents: mounted.controller.agents.map(({ id }) => id),
        unread: mounted.controller.readState.map(({ channelId }) => channelId),
      })
      const loaded = { channels: ['open'], selected: 'open', agents: ['agent'], unread: ['open'] }
      expect(shown()).toEqual(loaded)
      failing = true
      mounted.deny()
      await mounted.client.refetchQueries({ queryKey: ['workspaces', workspaceId] })
      await tick()
      expect(shown()).toEqual(loaded)
    } finally {
      mounted.close()
    }
  })
}
