// Whether the workspace shares with guests is asked once and kept. A computer with a saved sign-in
// opens its local workspace first, under the same workspace id and with no session: that refused
// read was kept too, so Share with a guest stayed away until ADEA was restarted.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { promisesSettled, until } from '../../../dev-view/tests/until'
import { headerOption, openHeaderOptions } from './header-options'
import type { ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = () => undefined
const settled = async () => undefined

const channel = {
  createdAt: '2026-12-25T00:00:00.000Z',
  id: 'c-guest',
  kind: 'group',
  lifecycleState: 'active',
  participants: [],
  title: 'Launch',
  updatedAt: '2026-12-25T00:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: 'w-guest',
} as unknown as ChannelSummary

function open(relayJson: () => Promise<unknown>) {
  const client = {
    listMessages: async () => ({ messages: [] }),
    localAgentPort: () => undefined,
    hasLocalAgent: () => false,
    relayJson,
  }
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={channel}
          client={client as never}
          draft=""
          guestShares={{ linkOrigin: 'https://example.test' }}
          onDraftChange={noop}
          onOpenDetails={noop}
          onOpenSearch={noop}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId="w-guest"
        />
      </QueryClientProvider>
    ),
    document.body
  )
}

test('a refused read before sign-in does not hide Share with a guest after it', async () => {
  let asked = 0
  open(async () => {
    asked += 1
    throw new Error('unauthenticated')
  })
  await until(() => asked > 0, 'the signed-out read', 10_000)
  await promisesSettled()
  expect(await openHeaderOptions()).not.toContain('share')
  dispose?.()
  dispose = undefined

  open(async () => ({ shares: [] }))
  await openHeaderOptions()
  await until(() => headerOption('share') !== undefined, 'Share with a guest', 5_000)
})
