import { afterEach, expect, test } from 'bun:test'
import { createEffect, createRoot, flush, onSettled, snapshot } from 'solid-js'

import { workspaceStore, type WorkspaceState } from '../src'

const initialState = snapshot(workspaceStore.getState())

afterEach(() => {
  workspaceStore.setState(initialState, true)
  flush()
})

/**
 * Solid 2 applies store writes on the next flush; read the state after it, as a
 * plain snapshot so the matchers compare data rather than the store proxy.
 */
function current(): WorkspaceState {
  flush()
  return snapshot(workspaceStore.getState())
}

test('the store keeps only ephemeral UI and Dev selection state', () => {
  // The state and data boundary contract (#302):
  // deep-linkable selection lives in the router's search params, so this list
  // pins exactly the fields that remain — layout, presentation hints, and the
  // Dev View selection family the router cannot reach. A selection fact that
  // grows a URL deep link must be REMOVED here, not mirrored.
  expect(Object.keys(current()).toSorted()).toEqual([
    'activeSurface',
    'cameraViewMode',
    'changeDraftAttachments',
    'collapsedProjectIds',
    'conversationAudienceEpochs',
    'devFocusMode',
    'draftAttachments',
    'drafts',
    'globalPanel',
    'invalidateConversationAudience',
    'mobileSidebarOpen',
    'newConversationOpen',
    'restoreConventionalState',
    'selectedAgentId',
    'selectedChannelId',
    'selectedDevPaneId',
    'selectedDevProjectId',
    'selectedProjectId',
    'selectedRuntimeNodeId',
    'selectedRuntimeSessionId',
    'selectedTaskId',
    'selectedWorkspaceId',
    'setActiveSurface',
    'setCameraViewMode',
    'setDevFocusMode',
    'setDraft',
    'setGlobalPanel',
    'setMobileSidebarOpen',
    'setNewConversationOpen',
    'setSelectedAgentId',
    'setSelectedChannelId',
    'setSelectedDevPaneId',
    'setSelectedDevProjectId',
    'setSelectedProjectId',
    'setSelectedRuntimeNodeId',
    'setSelectedRuntimeSessionId',
    'setSelectedTaskId',
    'setSelectedWorkspaceId',
    'setSidebarGroupBy',
    'setThreadRootMessageId',
    'sidebarGroupBy',
    'switchWorkspace',
    'threadRootMessageId',
    'toggleProjectCollapsed',
  ])
})

test('conventional state replacement removes stale nested owner data', () => {
  workspaceStore.setState({
    drafts: { 'old-owner-channel': 'private draft' },
    sidebarGroupBy: { 'old-owner-workspace': 'project' },
  })

  workspaceStore.replaceConventionalState({ drafts: {}, sidebarGroupBy: {} })

  expect(current().drafts).toEqual({})
  expect(current().sidebarGroupBy).toEqual({})
})

test('conversation audience invalidation clears channel/thread without resetting direct runtime sessions', () => {
  workspaceStore.setState({
    selectedWorkspaceId: 'work',
    selectedChannelId: 'private-channel',
    threadRootMessageId: 'private-root',
    selectedRuntimeNodeId: 'node',
    selectedDevProjectId: 'dev-project',
    selectedRuntimeSessionId: 'direct-session',
    selectedDevPaneId: 'terminal',
  })
  current().invalidateConversationAudience('other')
  expect(current().selectedChannelId).toBe('private-channel')
  current().invalidateConversationAudience('work')
  expect(current()).toMatchObject({
    selectedChannelId: null,
    threadRootMessageId: null,
    selectedRuntimeNodeId: 'node',
    selectedDevProjectId: 'dev-project',
    selectedRuntimeSessionId: 'direct-session',
    selectedDevPaneId: 'terminal',
  })
  expect(current().conversationAudienceEpochs).toMatchObject({ work: 1, other: 1 })
})

test('conversation audience invalidation clears bootstrap selection and preserves direct runtime authority', () => {
  workspaceStore.setState({
    selectedWorkspaceId: null,
    selectedChannelId: 'bootstrap-channel',
    threadRootMessageId: 'bootstrap-thread',
    selectedRuntimeNodeId: 'node',
    selectedDevProjectId: 'dev-project',
    selectedRuntimeSessionId: 'direct-session',
    selectedDevPaneId: 'terminal',
  })
  current().invalidateConversationAudience('bootstrap-workspace')
  expect(current()).toMatchObject({
    selectedWorkspaceId: null,
    selectedChannelId: null,
    threadRootMessageId: null,
    selectedRuntimeNodeId: 'node',
    selectedDevProjectId: 'dev-project',
    selectedRuntimeSessionId: 'direct-session',
    selectedDevPaneId: 'terminal',
  })
})

test('Dev selections reset at their authority boundaries without storing durable records', () => {
  workspaceStore.setState({
    selectedRuntimeNodeId: 'node-a',
    selectedDevProjectId: 'project-a',
    selectedRuntimeSessionId: 'session-a',
    selectedDevPaneId: 'pane-a',
    collapsedProjectIds: ['project-a'],
    devFocusMode: true,
  })

  current().setSelectedRuntimeNodeId('node-b')
  expect(current()).toMatchObject({
    selectedRuntimeNodeId: 'node-b',
    selectedDevProjectId: null,
    selectedRuntimeSessionId: null,
    selectedDevPaneId: null,
    // Collapse is keyed by cloud project id, which a runtime node does not
    // change: the shared set survives the node switch.
    collapsedProjectIds: ['project-a'],
    devFocusMode: false,
  })

  current().setSelectedDevProjectId('project-b')
  current().setSelectedRuntimeSessionId('session-b')
  current().setSelectedDevPaneId('pane-b')
  current().setSelectedDevProjectId('project-c')
  expect(current()).toMatchObject({
    selectedDevProjectId: 'project-c',
    selectedRuntimeSessionId: null,
    selectedDevPaneId: null,
  })
})

test('switchWorkspace starts a fresh workspace context', () => {
  workspaceStore.setState({
    activeSurface: 'tasks',
    newConversationOpen: true,
    cameraViewMode: 'perspective',
    collapsedProjectIds: ['project-work'],
    drafts: { 'channel-work': 'unsent work' },
    globalPanel: 'plugins',
    mobileSidebarOpen: true,
    selectedAgentId: 'agent-work',
    selectedChannelId: 'channel-work',
    selectedProjectId: 'project-work',
    selectedTaskId: 'task-work',
    selectedWorkspaceId: 'workspace-work',
    selectedRuntimeNodeId: 'node-work',
    selectedDevProjectId: 'project-work',
    selectedRuntimeSessionId: 'session-work',
    selectedDevPaneId: 'pane-work',
    devFocusMode: true,
    threadRootMessageId: 'thread-work',
  })

  current().switchWorkspace('workspace-home')

  expect(current()).toMatchObject({
    activeSurface: 'agents',
    newConversationOpen: false,
    cameraViewMode: 'orthographic',
    collapsedProjectIds: [],
    drafts: {},
    globalPanel: null,
    // The sidebar open/closed choice persists across workspace switches at
    // every viewport width.
    mobileSidebarOpen: true,
    selectedAgentId: null,
    selectedChannelId: null,
    selectedProjectId: null,
    selectedTaskId: null,
    selectedWorkspaceId: 'workspace-home',
    selectedRuntimeNodeId: null,
    selectedDevProjectId: null,
    selectedRuntimeSessionId: null,
    selectedDevPaneId: null,
    devFocusMode: false,
    threadRootMessageId: null,
  })
})

test('an unsent message is still there after looking at another workspace', () => {
  current().setSelectedWorkspaceId('workspace-work')
  current().setDraft('channel-work', 'unsent reply')
  current().setDraft('new-conversation', 'unsent for work')
  current().setDraft('attachments:new-conversation', '["work-file"]')

  current().switchWorkspace('workspace-home')
  flush()
  // Text typed for one workspace is never offered as another's new conversation.
  expect(current().drafts['new-conversation'] ?? '').toBe('')
  expect(current().drafts['attachments:new-conversation'] ?? '').toBe('')
  current().setDraft('new-conversation', 'unsent for home')

  current().switchWorkspace('workspace-work')
  flush()
  expect(current().drafts['channel-work']).toBe('unsent reply')
  expect(current().drafts['new-conversation']).toBe('unsent for work')
  expect(current().drafts['attachments:new-conversation']).toBe('["work-file"]')

  // The workspace's own summary arriving again changes nothing.
  current().switchWorkspace('workspace-work', { preserveDevSelection: true })
  flush()
  expect(current().drafts['new-conversation']).toBe('unsent for work')
  current().switchWorkspace('workspace-home')
  flush()
  expect(current().drafts['new-conversation']).toBe('unsent for home')
})

test('attachments leave with the drafts they belong to', () => {
  const attach = () => {
    current().changeDraftAttachments('channel-work', (ids) => [...ids, 'artifact-a'])
    current().changeDraftAttachments('channel-work', (ids) => [...ids, 'artifact-b'])
  }
  attach()
  expect(current().draftAttachments).toEqual({ 'channel-work': ['artifact-a', 'artifact-b'] })
  current().switchWorkspace('workspace-home')
  expect(current().draftAttachments).toEqual({})
  // Another person's saved state replaces this one's.
  attach()
  workspaceStore.replaceConventionalState({ drafts: {} })
  expect(current().draftAttachments).toEqual({})
})

test('switchWorkspace preserves the Dev selection family when asked', () => {
  workspaceStore.setState({
    selectedWorkspaceId: 'workspace-work',
    selectedProjectId: 'project-work',
    selectedChannelId: 'channel-work',
    drafts: { 'channel-work': 'unsent work' },
    selectedDevProjectId: 'project-recovered',
    selectedRuntimeSessionId: 'session-recovered',
    selectedDevPaneId: 'pane-work',
  })

  current().switchWorkspace('workspace-next', {
    preserveDevSelection: true,
  })

  expect(current()).toMatchObject({
    selectedWorkspaceId: 'workspace-next',
    // The freshly recovered Dev deep-link selection survives the reconcile.
    selectedDevProjectId: 'project-recovered',
    selectedRuntimeSessionId: 'session-recovered',
    // Only the Dev selection family survives; the context reset still runs.
    selectedProjectId: null,
    selectedChannelId: null,
    drafts: {},
  })
})

test('the sidebar grouping is kept per workspace across switches', () => {
  current().setSelectedWorkspaceId('workspace-work')
  current().setSidebarGroupBy('workspace-work', 'status')
  current().switchWorkspace('workspace-home')
  current().setSidebarGroupBy('workspace-home', 'recent')

  expect(current().sidebarGroupBy).toEqual({
    'workspace-work': 'status',
    'workspace-home': 'recent',
  })
})

test('Dev, Chat and Virtual share one collapsed-project set', () => {
  // The Dev sidebar and the Chat/Virtual sidebars both toggle through
  // toggleProjectCollapsed: collapsing a project in one view collapses the
  // same cloud project in the others.
  current().toggleProjectCollapsed('project-a')
  current().toggleProjectCollapsed('project-b')
  expect(current().collapsedProjectIds).toEqual(['project-a', 'project-b'])
  current().toggleProjectCollapsed('project-a')
  expect(current().collapsedProjectIds).toEqual(['project-b'])
})

test('subscribers get a plain snapshot after each flush that changed the state', () => {
  const seen: Array<string | null> = []
  const unsubscribe = createRoot(() =>
    workspaceStore.subscribe((state) => seen.push(state.selectedChannelId))
  )
  flush()
  expect(seen).toEqual([null])

  workspaceStore.getState().setSelectedChannelId('channel-a')
  workspaceStore.getState().setDraft('channel-a', 'draft')
  flush()
  expect(seen).toEqual([null, 'channel-a'])

  unsubscribe()
  workspaceStore.getState().setSelectedChannelId('channel-b')
  flush()
  expect(seen).toEqual([null, 'channel-a'])
})

test('an action called from an effect apply reads no reactive field', () => {
  // Solid 2 warns (STRICT_READ_UNTRACKED) when an apply reads a reactive value in a development
  // build. Actions are plain functions, so calling one is not a read of the store.
  const warnings: string[] = []
  const warn = console.warn
  console.warn = (...args: unknown[]) => warnings.push(String(args[0]))
  try {
    const dispose = createRoot((disposeRoot) => {
      createEffect(
        () => 'channel-a',
        (channelId) => {
          workspaceStore.getState().setSelectedChannelId(channelId)
        }
      )
      return disposeRoot
    })
    flush()
    expect(current().selectedChannelId).toBe('channel-a')
    dispose()
  } finally {
    console.warn = warn
  }
  expect(warnings.filter((message) => message.includes('STRICT_READ_UNTRACKED'))).toEqual([])
})

test('a subscription made from an effect apply or onSettled outlives that scope until unsubscribed', () => {
  // Neither scope may create a reactive primitive; the store owns its subscriptions.
  const seen: Array<string | null> = []
  const unsubscribes: Array<() => void> = []
  const dispose = createRoot((disposeRoot) => {
    createEffect(
      () => true,
      () => {
        unsubscribes.push(workspaceStore.subscribe((state) => seen.push(state.selectedTaskId)))
      }
    )
    onSettled(() => {
      unsubscribes.push(workspaceStore.subscribe((state) => seen.push(state.selectedAgentId)))
    })
    return disposeRoot
  })
  flush()
  flush()
  expect(seen).toEqual([null, null])

  dispose()
  workspaceStore.getState().setSelectedTaskId('task-a')
  flush()
  expect(seen).toEqual([null, null, 'task-a', null])

  for (const unsubscribe of unsubscribes) unsubscribe()
  workspaceStore.getState().setSelectedTaskId('task-b')
  flush()
  expect(seen).toEqual([null, null, 'task-a', null])
})

test('snapshot() is plain and already holds the writes of this tick', () => {
  workspaceStore.getState().setSelectedChannelId('channel-now')
  workspaceStore.getState().setDraft('channel-now', 'same-tick draft')
  const now = workspaceStore.snapshot()
  // getState() still reads the committed value until the flush; the snapshot sees the write.
  expect(workspaceStore.getState().selectedChannelId).toBeNull()
  expect(now.selectedChannelId).toBe('channel-now')
  expect(now.drafts).toEqual({ 'channel-now': 'same-tick draft' })
  expect(workspaceStore.getState().drafts).toEqual({})
  flush()
  expect(workspaceStore.getState().selectedChannelId).toBe('channel-now')
})

test('a new conversation is shown over the selection, without replacing it', () => {
  expect(current().newConversationOpen).toBe(false)
  workspaceStore.setState({ selectedChannelId: 'channel-previous' })
  current().setNewConversationOpen(true)
  expect(current()).toMatchObject({
    newConversationOpen: true,
    selectedChannelId: 'channel-previous',
  })
  current().setNewConversationOpen(false)
  expect(current().newConversationOpen).toBe(false)
})
