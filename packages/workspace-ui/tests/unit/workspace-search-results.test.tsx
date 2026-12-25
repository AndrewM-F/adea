import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { ChannelSummary, MessageSummary, WorkspaceSearchResult } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { messageQueryKeys } = await import('@adea-ai/data')
const { WorkspaceSearchDialog } = await import('../../src/workspace-utility-dialogs')
const { promisesSettled, until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const rows = () =>
  [...document.querySelectorAll('[cmdk-item], [role="option"]')].map((item) => item.textContent)
const type = (text: string) => {
  const input = document.querySelector<HTMLInputElement>('input')!
  input.value = text
  input.dispatchEvent(new InputEvent('input', { bubbles: true }))
}
const enter = () =>
  document
    .querySelector('input')!
    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))

function search(remote: (query: string) => Promise<readonly WorkspaceSearchResult[]>) {
  const picked: string[] = []
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(messageQueryKeys.list('w', 'c1'), {
    messages: [
      {
        artifactIds: [],
        bodyText: 'The launch plan is ready',
        channelId: 'c1',
        createdAt: '2026-12-01T00:00:00.000Z',
        deleted: false,
        id: 'm1',
        mentions: [],
        sender: { kind: 'user', userId: 'u' },
        sequence: 1,
        updatedAt: '2026-12-01T00:00:00.000Z',
        version: 1,
        workspaceId: 'w',
      } as unknown as MessageSummary,
    ],
  })
  dispose = render(
    () => (
      <QueryClientProvider client={queryClient}>
        <WorkspaceSearchDialog
          agents={[]}
          artifacts={[]}
          channels={[{ id: 'c1', title: 'Product', kind: 'project' } as ChannelSummary]}
          client={
            {
              searchWorkspace: async (_workspaceId: string, query: string) => ({
                results: await remote(query),
              }),
            } as never
          }
          onClose={() => undefined}
          online
          onSelect={(result) => picked.push(`${result.kind}:${result.id}`)}
          open
          projects={[]}
          tasks={[]}
          workspaceId="w"
        />
      </QueryClientProvider>
    ),
    document.body
  )
  return { picked }
}
const file = (name: string): WorkspaceSearchResult => ({
  id: name,
  kind: 'artifact',
  label: name,
  secondary: 'text/markdown',
  workspaceId: 'w',
})

test('Enter right after typing never opens a match of the previous search', async () => {
  const never = new Promise<never>(() => undefined)
  const view = search((query) => (query === 'plan' ? Promise.resolve([file('plan.md')]) : never))
  type('plan')
  await until(() => rows().some((row) => row?.includes('plan.md')), 'the first search')
  expect(rows().some((row) => row?.includes('launch plan'))).toBe(true)
  type('zebra')
  await promisesSettled()
  enter()
  expect(view.picked).toEqual([])
  expect(rows()).toEqual([])
  // The new search has not answered: nothing says there is no match yet.
  expect(document.body.textContent).not.toContain('No workspace item matches')
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(rows()).toEqual([])
  expect(document.body.textContent).not.toContain('No workspace item matches')
})
