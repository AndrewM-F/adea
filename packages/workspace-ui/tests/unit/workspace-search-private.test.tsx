import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type { AgentSummary, ChannelSummary, TaskSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { createSignal } = await import('solid-js')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { messageQueryKeys } = await import('@adea-ai/data')
const { WorkspaceSearchDialog } = await import('../../src/workspace-utility-dialogs')
const { until } = await import('./until')
type PrivateContentResolver = import('../../src/platform').PrivateContentResolver

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const shownMatches = () =>
  [...document.querySelectorAll('[cmdk-item], [role="option"]')].map((item) => item.textContent)
const task = (id: string) => ({ id, title: `Task ${id}` }) as TaskSummary

test('private search runs once per query and reads each matched message once', async () => {
  const searches: string[] = []
  const reads: string[] = []
  const privateContent = {
    read: async () => ({ plaintext: '' }),
    search: async ({ query }: { query: string }) => {
      searches.push(query)
      return [
        { contentId: 'content-1', contentType: 'message_body', messageId: 'm1', snippet: query },
      ]
    },
  } as unknown as PrivateContentResolver
  const client = {
    getMessage: async (_workspaceId: string, messageId: string) => {
      reads.push(messageId)
      return { message: { channelId: 'channel-1', id: messageId } }
    },
  } as unknown as AgentHqApiClient
  const [tasks, setTasks] = createSignal<readonly TaskSummary[]>([task('t1')])
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={[]}
          artifacts={[]}
          channels={[]}
          client={client}
          onClose={() => undefined}
          online
          onSelect={() => undefined}
          open
          privateContent={privateContent}
          projects={[]}
          scopeChannelId="channel-1"
          tasks={tasks()}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const input = document.querySelector<HTMLInputElement>('input')!
  const PRIVATE = 'Private message · this device only'
  const search = async (text: string) => {
    input.value = text
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    await until(() => searches.at(-1) === text, `the device search for "${text}"`)
    // The match is listed once its message is read, or found in the cache.
    await until(() => shownMatches().includes(`${text} ${PRIVATE}`), `the match for "${text}"`)
  }
  await search('plan')
  expect(searches).toEqual(['plan'])
  // A task-list refresh while the palette is open does not search the device again.
  // The search effect would run as the signal changes, so the check needs no wait.
  setTasks([task('t1'), task('t2')])
  expect(searches).toEqual(['plan'])
  // A second query that matches the same message does not read it again.
  await search('planning')
  expect(searches).toEqual(['plan', 'planning'])
  expect(reads).toEqual(['m1'])
  // The palette says how many results there are and which one is active; the list itself is quiet,
  // or every keystroke would read all of it out.
  expect(document.querySelector('[role="listbox"]')?.closest('[aria-live]')).toBeNull()
  expect(document.querySelector('[role="listbox"]')).not.toBeNull()
})

const conversation = (id: string, title: string, agentId?: string) =>
  ({
    id,
    title,
    kind: agentId ? 'direct_agent' : 'group',
    ...(agentId ? { agentId } : {}),
    lifecycleState: 'active',
  }) as unknown as ChannelSummary
const remoteHit = (id: string, label: string) => ({
  id,
  kind: 'artifact' as const,
  label,
  secondary: 'text/plain',
  workspaceId: 'workspace-1',
})

function openSearch(
  input: Readonly<{
    agents?: readonly AgentSummary[]
    channels?: readonly ChannelSummary[]
    privateSearch?: (query: string) => Promise<readonly { contentId: string; taskId: string }[]>
    remote?: (query: string) => Promise<readonly ReturnType<typeof remoteHit>[]>
    scopeChannelId?: string
    tasks?: readonly TaskSummary[]
  }>
) {
  const asked: string[] = []
  const chosen: string[] = []
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={input.agents ?? []}
          artifacts={[]}
          channels={input.channels ?? []}
          client={
            {
              searchWorkspace: async (_workspaceId: string, query: string) => {
                asked.push(query)
                return { results: (await input.remote?.(query)) ?? [] }
              },
            } as unknown as AgentHqApiClient
          }
          onClose={() => undefined}
          online
          onSelect={(result) => chosen.push(result.id)}
          open
          {...(input.privateSearch
            ? {
                privateContent: {
                  search: ({ query }: { query: string }) => input.privateSearch!(query),
                } as unknown as PrivateContentResolver,
              }
            : {})}
          projects={[]}
          {...(input.scopeChannelId ? { scopeChannelId: input.scopeChannelId } : {})}
          tasks={input.tasks ?? []}
          workspaceId="workspace-1"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  const field = document.querySelector<HTMLInputElement>('input')!
  return {
    asked,
    chosen,
    queryClient,
    type: (text: string) => {
      field.value = text
      field.dispatchEvent(new InputEvent('input', { bubbles: true }))
    },
    press: (key: string) =>
      field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
  }
}
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')]
const privateTaskListed = () =>
  options().some((item) => item.textContent?.includes('private task content'))
const messageOptions = () => options().filter((item) => item.textContent?.includes('· Message'))
const highlighted = () =>
  options().find((item) => item.getAttribute('aria-selected') === 'true')?.textContent
const saysNoMatch = () => document.body.textContent.includes('matches “')
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

test('nothing is called a miss before the search has run', async () => {
  const search = openSearch({ scopeChannelId: 'channel-1' })
  search.type('p')
  await settle()
  // One letter is never searched, so it cannot have missed.
  expect(saysNoMatch()).toBe(false)
  search.type('plan')
  await settle()
  expect(saysNoMatch()).toBe(false)
  await until(saysNoMatch, 'the miss once the search ran')
})

test('a match for the previous query is not offered while the next one is searched', async () => {
  const search = openSearch({
    tasks: [{ id: 't1', title: 'Quarterly numbers' } as TaskSummary],
    privateSearch: (query) =>
      query === 'budget'
        ? Promise.resolve([{ contentId: 'c1', taskId: 't1', snippet: 'budget' }])
        : new Promise(() => undefined),
  })
  search.type('budget')
  await until(privateTaskListed, 'the private match')
  search.type('zebra')
  await until(() => search.asked.includes('zebra'), 'the next search')
  await settle()
  expect(privateTaskListed()).toBe(false)
})

test('a slower answer landing above the highlighted result does not move the highlight', async () => {
  let answer!: (matches: readonly { contentId: string; taskId: string }[]) => void
  const search = openSearch({
    remote: async () => [remoteHit('r1', 'Brief one'), remoteHit('r2', 'Brief two')],
    tasks: [{ id: 't1', title: 'Quarterly numbers' } as TaskSummary],
    privateSearch: () =>
      new Promise((resolve) => {
        answer = resolve
      }),
  })
  search.type('zz')
  await until(() => options().length === 2, 'the server matches')
  search.press('ArrowDown')
  await until(() => highlighted()?.startsWith('Brief two') === true, 'the second result')
  answer([{ contentId: 'c1', taskId: 't1' }])
  await until(() => options().length === 3, 'the private match')
  await settle()
  expect(highlighted()).toStartWith('Brief two')
  search.press('Enter')
  expect(search.chosen).toEqual(['r2'])
})

test('a pasted text longer than the server accepts is searched on this device only', async () => {
  const search = openSearch({ channels: [conversation('channel-1', 'Launch')] })
  const long = 'the exact words of a long message '.repeat(5).trim()
  search.queryClient.setQueryData(messageQueryKeys.list('workspace-1', 'channel-1'), {
    messages: [
      {
        id: 'm1',
        bodyText: long,
        channelId: 'channel-1',
        createdAt: '2026-10-31T00:00:00.000Z',
        deleted: false,
        sender: { kind: 'user', userId: 'me' },
        version: 1,
        workspaceId: 'workspace-1',
      },
    ],
  })
  search.type(long)
  await until(() => options().length === 1, 'the message')
  expect(search.asked).toEqual([])
})

test('messages of a deleted conversation are not offered: there is nothing left to open', async () => {
  const search = openSearch({ channels: [conversation('kept', 'Kept')] })
  for (const channelId of ['kept', 'deleted'])
    search.queryClient.setQueryData(messageQueryKeys.list('workspace-1', channelId), {
      messages: [
        {
          id: `m-${channelId}`,
          bodyText: `lumen in ${channelId}`,
          channelId,
          createdAt: '2026-10-31T00:00:00.000Z',
          deleted: false,
          sender: { kind: 'user', userId: 'me' },
          version: 1,
          workspaceId: 'workspace-1',
        },
      ],
    })
  search.type('lumen')
  await until(() => messageOptions().length > 0, 'the messages')
  expect(messageOptions().map((item) => item.textContent)).toEqual(['lumen in kept Kept · Message'])
})

test('a conversation is found under the name the sidebar gives it', async () => {
  const search = openSearch({
    agents: [
      { id: 'octy', name: 'Octy' },
      { id: 'bob', name: 'Bob' },
    ] as unknown as AgentSummary[],
    channels: [
      conversation('c-octy', 'Direct conversation', 'octy'),
      conversation('c-bob', 'Direct conversation', 'bob'),
    ],
    remote: async () => [
      {
        id: 'c-octy',
        kind: 'channel' as never,
        label: 'Direct conversation',
        secondary: 'Conversation',
        workspaceId: 'workspace-1',
      },
    ],
  })
  search.type('octy')
  await until(() => search.asked.includes('octy'), 'the server search')
  await settle()
  const named = options().map((item) => item.textContent)
  expect(named).toContain('Octy Direct Agent conversation')
  expect(named.filter((text) => text?.startsWith('Direct conversation'))).toEqual([])
})
