// A reader of the workspace store must never see a new conversation audience epoch beside the
// replaced audience's channel selection: invalidating an audience is one store write.
import { expect, mock, test } from 'bun:test'
import { flush } from 'solid-js'

const actualStore = await import('solid-js')
// The mock rebinds the module's exports, so keep the real one first.
const realCreateStore = actualStore.createStore
let writes = 0
mock.module('solid-js', () => ({
  ...actualStore,
  createStore: <T extends object>(initial: T) => {
    const [state, setState] = realCreateStore(initial)
    const counted = ((...args: unknown[]) => {
      writes += 1
      return (setState as (...rest: unknown[]) => unknown)(...args)
    }) as typeof setState
    return [state, counted] as const
  },
}))

// A module instance of its own, built on the counting store.
const { workspaceStore } =
  (await import('../src/index.ts?audience-batch')) as typeof import('../src')

test('invalidating the active audience is one write that already clears its selection', () => {
  workspaceStore.setState({
    selectedWorkspaceId: 'work',
    selectedChannelId: 'channel',
    threadRootMessageId: 'root',
  })
  flush()
  writes = 0
  workspaceStore.getState().invalidateConversationAudience('work')
  expect(writes).toBe(1)
  flush()
  expect(workspaceStore.getState()).toMatchObject({
    conversationAudienceEpochs: { work: 1 },
    selectedChannelId: null,
    threadRootMessageId: null,
  })

  writes = 0
  workspaceStore.getState().invalidateConversationAudience('other')
  expect(writes).toBe(1)
  flush()
  expect(workspaceStore.getState().selectedChannelId).toBeNull()
})
