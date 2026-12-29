// The header of a direct conversation: guest links and adding people are ADEA's to do, so a
// conversation kept on this computer neither offers them nor asks ADEA about them.
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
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

const { promisesSettled, until } = await import('./until')
const { openHeaderOptions } = await import('./header-options')

const noop = () => undefined
const settled = async () => undefined

const channel = (id: string, version: number) =>
  ({
    createdAt: '2026-08-30T12:00:00.000Z',
    id,
    kind: 'project',
    lifecycleState: 'active',
    participants: [],
    title: `Channel ${id}`,
    updatedAt: `2026-08-30T12:00:0${version}.000Z`,
    version,
    visibility: 'workspace',
    workspaceId: 'w',
  }) as unknown as ChannelSummary

const direct = {
  ...channel('c1', 1),
  kind: 'direct_agent',
  agentId: 'octy',
} as unknown as ChannelSummary
const headerButton = (label: string) => document.querySelector(`button[aria-label="${label}"]`)

function mountDirect(workspaceId: string, keptHere: boolean) {
  const relayed: string[] = []
  const client = {
    hasLocalAgent: () => keptHere,
    listMessages: async () => ({ messages: [] }),
    relayJson: async (path: string) => {
      relayed.push(path)
      return { shares: [] }
    },
  } as never
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[]}
          artifacts={[]}
          channel={direct}
          client={client}
          draft=""
          guestShares={{ linkOrigin: 'https://octy.example' }}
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
          workspaceId={workspaceId}
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return relayed
}

test('a workspace on ADEA offers guest links and adding people in a direct conversation', async () => {
  const relayed = mountDirect('w-shared', false)
  await until(() => relayed.length > 0, 'the guest links read')
  await promisesSettled()
  expect(await openHeaderOptions()).toContain('share')
  expect(headerButton('Add people or agents')).not.toBeNull()
  expect(relayed).toHaveLength(1)
})

test('a conversation kept on this computer offers no adding people, which only ADEA can do', async () => {
  mountDirect('w-here', true)
  await until(() => headerButton('Search this conversation') !== null, 'the header')
  expect(headerButton('Add people or agents')).toBeNull()
})

test('a conversation kept on this computer never asks ADEA for guest links', async () => {
  const relayed = mountDirect('w-here-links', true)
  await until(() => headerButton('Search this conversation') !== null, 'the header')
  // The guest link module is loaded before it asks, so wait on that same load.
  await import('../../src/guest-share-model')
  await promisesSettled()
  expect(relayed).toEqual([])
  expect(await openHeaderOptions()).not.toContain('share')
})
